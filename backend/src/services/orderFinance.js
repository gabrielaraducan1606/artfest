// src/services/orderFinance.js
//
// Banii unei comenzi plătite cu cardul: transferurile către vânzători și rambursarea clientului.
// Singurul loc care creează transferuri de comandă, reversări și rambursări.
//
// Regula de siguranță (valabilă cu oricâte instanțe backend): orice operațiune se salvează în baza de
// date ÎNAINTE de apelul Stripe, într-o tranzacție care blochează rândul comenzii (FOR UPDATE).
//   - transferul: OrderTransfer INTENT, doar dacă nu există nicio rambursare și comanda nu e anulată;
//   - rambursarea: OrderRefund activ (cel mult unul per comandă), doar dacă niciun transfer nu e în curs.
// Deci una dintre ele o vede mereu pe cealaltă, chiar dacă procesul sau conexiunea cade în timpul
// apelului Stripe. Un rezultat necunoscut (timeout) rămâne UNKNOWN și blochează, nu se presupune eșuat.
//
// Sumele vin mereu din Stripe (orderStripeState.js), nu din Neon.

import { randomUUID } from "node:crypto";
import { getOrderPaymentBlockReason } from "./orderPaymentBlock.js";
import { inspectOrderTransfers, isLiveRefund, listChargeRefunds, refundableCents } from "./orderStripeState.js";
import {
  applyCostRecovery, costRecoveryConfig, costTrackingEnabled, recordRefundFeeCosts, recordTransferShortfall, recoveredFromTransfer, releaseRecoveriesOfUnsentTransfers,
  reopenRecoveriesForReversal, safely, settleShortfallByReversal,
} from "./vendorCosts.js";

/**
 * Sold insuficient la vânzător: implicit rambursarea se OPREȘTE (decizie Admin). Cu REFUND_COVER_VENDOR_SHORTFALL=true
 * clientul e rambursat integral oricum (din soldul Artfest), iar suma rămasă la vânzător se înregistrează ca
 * datorie (VendorCostCharge TRANSFER_NOT_RECOVERED). Oprit până la aprobarea regulilor contractuale.
 */
export const coverVendorShortfall = (env = process.env) =>
  String(env.REFUND_COVER_VENDOR_SHORTFALL || "").trim().toLowerCase() === "true" && String(env.VENDOR_COST_TRACKING_ENABLED || "").trim().toLowerCase() === "true";

export const RUNNING_REFUND_STATUSES = Object.freeze(["STARTED", "RECOVERING", "REFUNDING"]);
export const ACTIVE_REFUND_STATUSES = Object.freeze([...RUNNING_REFUND_STATUSES, "PENDING", "BLOCKED"]);
export const OPEN_TRANSFER_STATUSES = Object.freeze(["INTENT", "UNKNOWN"]);

// peste durata maximă a unui apel Stripe (STRIPE_CALL, cu reîncercări)
export const OPERATION_STALE_MS = 5 * 60 * 1000;
const STRIPE_CALL = { timeout: 20_000, maxNetworkRetries: 2 };

// după fereastra în care Stripe reia singur un webhook (3 zile), o plată nedistribuită e „istorică”
const AUTO_TRANSFER_MAX_AGE_MS = 4 * 24 * 60 * 60 * 1000;

const MESSAGES = {
  stripe_unavailable: "Nu am putut verifica plata în Stripe. Încearcă din nou peste câteva minute.",
  payment_not_found: "Plata nu există în contul Stripe al platformei (identificator greșit, alt cont sau alt mod: test / live). Nimic nu se poate rambursa de aici; verifică plata în Stripe Dashboard.",
  payment_disputed: "Plata este contestată la bancă. Rezolvă contestația din Stripe Dashboard; o rambursare ar putea plăti clientul de două ori.",
  transfer_in_progress: "Un transfer către vânzător este în curs sau are rezultat neconfirmat. Încearcă din nou peste câteva minute.",
  refund_in_progress: "O altă rambursare pentru această comandă este deja în curs sau așteaptă rezolvare.",
  transfers_unavailable: "Nu am putut verifica în Stripe transferurile către vânzători. Nu s-a rambursat nimic. Încearcă din nou peste câteva minute.",
  transfers_ambiguous: "Există transferuri Stripe care nu pot fi atribuite sigur acestei comenzi. Rambursarea a fost oprită pentru verificare manuală în Stripe.",
  vendor_insufficient_funds: "Vânzătorul nu are fonduri suficiente în Stripe pentru recuperarea sumei. Clientul NU a fost rambursat și Artfest nu a avansat bani. Stabilește soluția cu vânzătorul, apoi reia rambursarea.",
  vendor_balance_unavailable: "Nu am putut verifica în Stripe soldul vânzătorului, așa că suma nu a fost recuperată, iar clientul NU a fost rambursat. Încearcă din nou peste câteva minute.",
  transfer_reversal_failed: "Stripe a refuzat recuperarea sumei de la vânzător. Clientul NU a fost rambursat.",
  reversal_outcome_unknown: "Nu știm încă dacă suma a fost recuperată de la vânzător. Clientul NU a fost rambursat. Reia rambursarea peste câteva minute.",
  client_refund_failed: "Rambursarea clientului a eșuat în Stripe. Sumele deja recuperate de la vânzători rămân înregistrate; reia rambursarea sau returnează banii pe altă cale.",
  refund_outcome_unknown: "Stripe nu a confirmat rezultatul rambursării. Reia operațiunea peste câteva minute: clientul nu va fi rambursat de două ori.",
  vendor_recovery_needed: "Clientul a fost rambursat direct din Stripe, dar suma transferată vânzătorului nu a fost recuperată. Apasă „Rambursează plata” pentru recuperare; clientul nu mai primește nimic în plus.",
  manual_close_needed: "Clientul a fost rambursat direct din Stripe, dar comanda este deja expediată sau are AWB activ. Verifică livrarea, apoi apasă „Rambursează plata” pentru închidere; clientul nu mai primește nimic în plus.",
  refund_not_confirmed_in_stripe: "Rambursarea din Stripe nu mai acoperă întreaga plată. Verifică plata în Stripe Dashboard.",
};
export const refundBlockMessage = (code) => MESSAGES[code] || "Rambursarea necesită verificare manuală.";

/** Plata nu există în Stripe (reîncercarea nu ajută) sau Stripe nu a răspuns. */
export const chargeErrorCode = (error) => (error?.code === "resource_missing" ? "payment_not_found" : "stripe_unavailable");

const isInsufficient = (error) => ["balance_insufficient", "insufficient_funds"].includes(error?.code);

/** Stripe a refuzat sigur cererea (nu s-a mișcat niciun ban)? Orice altceva = rezultat necunoscut. */
function isDefiniteRefusal(error) {
  if (isInsufficient(error)) return true;
  const status = Number(error?.statusCode || error?.raw?.statusCode || 0);
  return status >= 400 && status < 500 && status !== 409;
}

const describe = (error) => String(error?.message || error || "").slice(0, 1000);
const now = () => new Date();
export const isStale = (row) => now() - new Date(row.updatedAt) >= OPERATION_STALE_MS;
const refundStatusOf = (refund) => (!isLiveRefund(refund) ? "FAILED" : !refund.status || refund.status === "succeeded" ? "SUCCEEDED" : "PENDING");

// webhookul și cererea Adminului / clientului se așteaptă una pe alta la blocarea comenzii:
// limita implicită Prisma (5 s) ar opri-o pe a doua la jumătate
export const LOCK_TX = Object.freeze({ maxWait: 10_000, timeout: 30_000 });

/** Blochează comanda până la sfârșitul tranzacției (plata, anularea și rambursarea trec pe rând). */
export const lockOrder = (tx, orderId) => tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${String(orderId)} FOR UPDATE`;

/* =========================================================
   Citirea transferurilor din Stripe, cu identificatorii din Neon
========================================================= */

export async function inspectTransfers({ prisma, stripe, orderId, charge }) {
  const where = { orderId: String(orderId), stripeTransferId: { not: null } };
  const [entries, rows] = await Promise.all([prisma.vendorEarningEntry.findMany({ where }), prisma.orderTransfer.findMany({ where })]);
  const knownTransferIds = [...new Set([...entries, ...rows].map((row) => row.stripeTransferId).filter(Boolean))];

  const result = await inspectOrderTransfers({ stripe, orderId, charge, knownTransferIds });
  const unattributed = result.issues.filter((issue) => issue.code === "unattributed_transfer");
  if (!unattributed.length) return result;

  // un transfer fără identificator contează doar dacă putea ajunge la un vânzător al comenzii:
  // conturile care aparțin sigur altor vânzători se exclud, un cont necunoscut rămâne neclar
  const shipments = await prisma.shipment.findMany({ where: { orderId: String(orderId) }, select: { vendorId: true } });
  const own = new Set(shipments.map((s) => s.vendorId));
  const vendors = await prisma.vendor.findMany({
    where: { stripeAccountId: { in: [...new Set(unattributed.map((issue) => issue.destination).filter(Boolean))] } },
    select: { id: true, stripeAccountId: true },
  });
  const foreign = new Set(vendors.filter((v) => !own.has(v.id)).map((v) => v.stripeAccountId));
  const issues = result.issues.filter((issue) => issue.code !== "unattributed_transfer" || !foreign.has(issue.destination));
  return { ...result, issues, state: issues.length ? "ambiguous" : result.transfers.length ? "found" : "none_confirmed" };
}

const isKnown = (inspected) => ["found", "none_confirmed"].includes(inspected.state);

/** Transferuri întrerupte (proces oprit, timeout): rezultatul real se ia din Stripe. */
async function settleStaleTransfers({ prisma, stripe, orderId, charge }) {
  const rows = await prisma.orderTransfer.findMany({ where: { orderId, status: { in: [...OPEN_TRANSFER_STATUSES] } } });
  const stale = rows.filter(isStale);
  if (!stale.length) return;

  const inspected = await inspectTransfers({ prisma, stripe, orderId, charge });
  if (!isKnown(inspected)) return;
  for (const row of stale) {
    const match = inspected.transfers.find((t) => t.vendorId === row.vendorId);
    await prisma.orderTransfer.updateMany({
      where: { id: row.id, status: row.status, updatedAt: row.updatedAt },
      data: match ? { status: "CREATED", stripeTransferId: match.id, error: null } : { status: "FAILED", error: "not_found_in_stripe" },
    });
  }
}

/* =========================================================
   Transferul către un vânzător (doar din webhook-ul plății)
========================================================= */

export class OrderTransferBlockedError extends Error {
  constructor(code) {
    super(`order_transfer_blocked:${code}`);
    this.code = code;
  }
}

/** Rambursarea comenzii (în curs, finalizată sau făcută din Dashboard), dacă există. */
export const findOrderRefund = (db, orderId, where = {}) =>
  db.orderRefund.findFirst({ where: { orderId: String(orderId), status: { notIn: ["FAILED", "CANCELLED"] }, ...where }, orderBy: { createdAt: "desc" } });

/**
 * Creează, o singură dată, transferul unui vânzător. `charge` se dă doar la RELUAREA unei plăți deja
 * marcate PAID: un transfer poate exista fără urmă în Neon, deci se caută întâi în Stripe.
 */
export async function createOrderTransfer({ prisma, stripe, order, vendorId, chargeId, charge = null, params, idempotencyKey, costRecovery = costRecoveryConfig() }) {
  const orderId = String(order.id);
  const key = { orderId, vendorId: String(vendorId), stripeChargeId: String(chargeId) };

  let existingId = null;
  if (charge) {
    const inspected = await inspectTransfers({ prisma, stripe, orderId, charge });
    if (!isKnown(inspected)) throw new OrderTransferBlockedError(`transfers_${inspected.state}`);
    const match = inspected.transfers.find((t) => t.vendorId === key.vendorId || (!t.vendorId && t.destination === params.destination));
    existingId = match?.id || null;
    if (!existingId && order.paidAt && now() - new Date(order.paidAt) > AUTO_TRANSFER_MAX_AGE_MS) {
      throw new OrderTransferBlockedError("historical_payment_needs_reconciliation");
    }
  }

  const row = await prisma.$transaction(async (tx) => {
    await lockOrder(tx, orderId);
    if (await findOrderRefund(tx, orderId)) throw new OrderTransferBlockedError("refund_exists");
    const blocked = getOrderPaymentBlockReason({ order: await tx.order.findUnique({ where: { id: orderId }, include: { shipments: true } }) });
    if (blocked) throw new OrderTransferBlockedError(blocked);

    const data = {
      amountCents: params.amount,
      currency: String(params.currency).toUpperCase(),
      error: null,
      updatedAt: now(),
      ...(existingId ? { status: "CREATED", stripeTransferId: existingId } : { status: "INTENT" }),
    };
    const current = await tx.orderTransfer.findFirst({ where: key });
    if (!current) {
      const created = await tx.orderTransfer.create({ data: { ...key, idempotencyKey, ...data } });
      if (existingId) return created;
      // compensarea costurilor datorate (doar cu recuperarea ACTIVĂ; oprită până la aprobarea regulilor)
      const recovered = await applyCostRecovery(tx, { vendorId: key.vendorId, orderTransferId: created.id, maxCents: params.amount - 1, config: costRecovery });
      return recovered ? tx.orderTransfer.update({ where: { id: created.id }, data: { amountCents: params.amount - recovered } }) : created;
    }
    if (current.status === "CREATED") return current;
    if (!existingId && current.status === "INTENT" && !isStale(current)) throw new OrderTransferBlockedError("transfer_in_progress");
    // Stripe repetă 24 h un refuz memorat pe aceeași cheie: după un refuz sigur (nicio sumă mutată), cheie nouă
    if (current.status === "FAILED") data.idempotencyKey = `order-transfer-${randomUUID()}`;
    // reluarea păstrează exact compensarea deja înregistrată pe acest transfer (aceeași sumă, aceeași cheie)
    // o interogare eșuată ar anula tranzacția: fără evidență activă (migrație aplicată) nu se citește nimic
    const recovered = costTrackingEnabled() ? await recoveredFromTransfer(tx, current.id) : 0;
    if (recovered > 0) data.amountCents = params.amount - recovered;
    return tx.orderTransfer.update({ where: { id: current.id }, data });
  }, LOCK_TX);
  if (row.status === "CREATED") return { id: row.stripeTransferId };

  const recoveredCents = params.amount - row.amountCents;
  const sendParams = recoveredCents > 0
    ? { ...params, amount: row.amountCents, metadata: { ...(params.metadata || {}), costRecoveredCents: String(recoveredCents) } }
    : params;
  let transfer;
  try {
    transfer = await stripe.transfers.create(sendParams, { ...STRIPE_CALL, idempotencyKey: row.idempotencyKey });
  } catch (error) {
    await prisma.orderTransfer.update({
      where: { id: row.id },
      data: { status: isDefiniteRefusal(error) ? "FAILED" : "UNKNOWN", error: describe(error), updatedAt: now() },
    });
    throw error;
  }
  await prisma.orderTransfer.update({
    where: { id: row.id },
    data: { status: "CREATED", stripeTransferId: transfer.id, error: null, updatedAt: now() },
  });
  return transfer;
}

/* =========================================================
   Rambursarea: rezervare și stare
========================================================= */

const refuse = (status, error, op = null) => ({ ok: false, status, error, message: refundBlockMessage(error), op });
const updateRefund = (prisma, op, data) => prisma.orderRefund.update({ where: { id: op.id }, data: { ...data, updatedAt: now() } });

/**
 * Rezervă rambursarea comenzii. Întoarce { op } sau { refused: cod }.
 * `id` fix = aceeași operațiune se reia (rambursarea unui retur).
 */
async function beginRefund({ prisma, orderId, chargeId, amountCents, currency, scope, source, actorId = null, id = null, seenDone = [] }) {
  return prisma.$transaction(async (tx) => {
    await lockOrder(tx, orderId);

    if (await tx.orderTransfer.findFirst({ where: { orderId, status: { in: [...OPEN_TRANSFER_STATUSES] } } })) return { refused: "transfer_in_progress" };

    const resume = async (row) => ({ op: await tx.orderRefund.update({ where: { id: row.id }, data: { status: "STARTED", actorId, updatedAt: now() } }) });

    const active = await tx.orderRefund.findFirst({ where: { orderId, status: { in: [...ACTIVE_REFUND_STATUSES] } } });
    if (active) {
      if (active.scope === scope && (!id || active.id === id)) {
        if (active.status === "PENDING") return { op: active };
        if (RUNNING_REFUND_STATUSES.includes(active.status) && !isStale(active)) return { refused: "refund_in_progress" };
        return resume(active);
      }
      // rambursarea integrală preia un retur blocat: ce s-a făcut deja se citește din Stripe
      const replaceable = scope === "FULL" && active.status === "BLOCKED" && (isStale(active) || !String(active.blockCode).endsWith("_unknown"));
      if (!replaceable) return { refused: "refund_in_progress" };
      await tx.orderRefund.update({ where: { id: active.id }, data: { status: "CANCELLED", updatedAt: now() } });
    }

    if (scope === "FULL") {
      // finalizată de altă cerere după ce am citit noi Stripe: nu înregistrăm a doua operațiune
      const done = await tx.orderRefund.findMany({ where: { orderId, scope, status: "SUCCEEDED" } });
      const other = done.find((row) => !seenDone.includes(row.id));
      if (other) return { op: other };
    }

    if (id) {
      const previous = await tx.orderRefund.findUnique({ where: { id } });
      if (previous?.status === "SUCCEEDED") return { op: previous };
      if (previous) return resume(previous);
    }

    const opId = id || randomUUID();
    return {
      op: await tx.orderRefund.create({
        data: {
          id: opId, orderId, stripeChargeId: chargeId, scope, source, actorId, amountCents,
          currency: String(currency || "RON").toUpperCase(),
          status: "STARTED",
          idempotencyKey: `order-refund-${opId}-${randomUUID()}`,
          updatedAt: now(),
        },
      }),
    };
  }, LOCK_TX);
}

/** Operațiunea se oprește: BLOCKED dacă s-au mișcat deja bani sau e nevoie de o decizie, altfel FAILED. */
async function stopRefund(prisma, op, code, { error = null, blocked = false } = {}) {
  const moved = await prisma.orderTransferReversal.findMany({ where: { refundId: op.id, status: { in: ["SUCCEEDED", "UNKNOWN"] } } });
  const status = blocked || moved.length || op.stripeRefundId ? "BLOCKED" : "FAILED";
  return updateRefund(prisma, op, { status, blockCode: code, error: error ? describe(error) : null });
}

export const blockRefund = (prisma, op, code) => updateRefund(prisma, op, { status: "BLOCKED", blockCode: code });

/** Rambursarea Stripe a operațiunii: cea salvată, altfel cea activă sau cea mai nouă legată prin metadata. */
export function ownRefund(op, refunds) {
  const linked = refunds.filter((r) => r.metadata?.refundOperationId === op.id);
  return refunds.find((r) => r.id === op.stripeRefundId) || linked.find(isLiveRefund) || linked[0] || null;
}

/** Starea operațiunii după rambursările reale din Stripe: PENDING | SUCCEEDED | FAILED | null (încă niciuna). */
export function refundOperationStatus({ op, charge, refunds }) {
  if (op.scope === "FULL" && refundableCents(charge, refunds) <= 0) {
    return refunds.some((r) => refundStatusOf(r) === "PENDING") ? "PENDING" : "SUCCEEDED";
  }
  const own = ownRefund(op, refunds);
  return own ? refundStatusOf(own) : null;
}

const FAILURE_REASONS = {
  lost_or_stolen_card: "cardul a fost declarat pierdut sau furat",
  expired_or_canceled_card: "cardul a expirat sau a fost anulat",
  charge_for_pending_refund_disputed: "clientul a contestat plata la bancă",
  insufficient_funds: "fonduri insuficiente în contul Stripe al platformei",
  declined: "banca a refuzat rambursarea",
  merchant_request: "rambursarea a fost anulată la cererea platformei",
};
/** Motivul eșecului, din Stripe (refund.failure_reason). */
export const refundFailureReason = (refund) =>
  refund?.status === "canceled" && !refund.failure_reason
    ? "rambursarea a fost anulată în Stripe"
    : FAILURE_REASONS[refund?.failure_reason] || "Stripe nu a comunicat un motiv";

/**
 * Scrie starea confirmată de Stripe, doar dacă operațiunea nu s-a schimbat între timp (webhook și
 * cerere în paralel); întoarce starea curentă. Un eșec rămâne BLOCKED: clientul trebuie încă plătit.
 */
export async function settleRefund(prisma, op, status, refund = null) {
  await prisma.orderRefund.updateMany({
    where: { id: op.id, status: op.status },
    data: {
      updatedAt: now(),
      ...(status === "FAILED"
        ? { status: "BLOCKED", blockCode: "client_refund_failed", error: refundFailureReason(refund), completedAt: null }
        : { status, blockCode: null, error: null, completedAt: status === "SUCCEEDED" ? now() : null }),
    },
  });
  const row = await prisma.orderRefund.findUnique({ where: { id: op.id } });
  if (row?.status === "SUCCEEDED" && op.status !== "SUCCEEDED") {
    await safely("costul rambursării", () => recordRefundFeeCosts({ prisma, orderRefundId: row.id }));
    await safely("compensările transferurilor neexecutate", () => releaseRecoveriesOfUnsentTransfers({ prisma, orderId: row.orderId }));
  }
  return row;
}

/* =========================================================
   Pașii Stripe: recuperarea de la vânzător, apoi plata clientului
========================================================= */

/**
 * Stripe NU refuză mereu o recuperare fără fonduri: contul vânzătorului poate trece pe minus, iar minusul îl
 * acoperă Artfest. De aceea soldul se verifică înainte. Se numără și banii în curs de disponibilizare: sunt ai lui.
 */
async function assertVendorFunds(stripe, transfer, amount) {
  let balance;
  try {
    balance = await stripe.balance.retrieve({}, { ...STRIPE_CALL, stripeAccount: transfer.destination?.id || transfer.destination });
  } catch (error) {
    throw Object.assign(new Error(describe(error)), { code: "vendor_balance_unavailable" });
  }
  const currency = String(transfer.currency).toLowerCase();
  const funds = [...(balance.available || []), ...(balance.pending || [])].filter((b) => b.currency === currency).reduce((total, b) => total + b.amount, 0);
  if (funds < amount) throw Object.assign(new Error(`Sold vânzător ${funds}, de recuperat ${amount} (${currency}, bani)`), { code: "insufficient_funds" });
}

/** `amountCents` lipsă = tot ce a rămas din transfer. */
async function recoverTransfer({ prisma, stripe, op, transfer, metadata, amountCents = null }) {
  const base = { vendorId: transfer.vendorId, transferId: transfer.id };
  let row;
  let amount = amountCents;
  try {
    const current = await stripe.transfers.retrieve(transfer.id);
    const left = Math.max(0, Number(current.amount || 0) - Number(current.amount_reversed || 0));
    amount = amountCents ?? left;
    row = await prisma.orderTransferReversal.findFirst({ where: { refundId: op.id, stripeTransferId: transfer.id } });

    if (!amount) {
      // reversat deja (manual, sau de o încercare al cărei răspuns s-a pierdut)
      if (row && row.status !== "SUCCEEDED") {
        await prisma.orderTransferReversal.update({ where: { id: row.id }, data: { status: "SUCCEEDED", error: null, updatedAt: now() } });
      }
      return { ...base, alreadyReversed: true, amountCents: 0 };
    }

    const newKey = () => `order-reversal-${randomUUID()}`;
    if (!row) {
      row = await prisma.orderTransferReversal.create({
        data: { refundId: op.id, stripeTransferId: transfer.id, amountCents: amount, status: "INTENT", idempotencyKey: newKey(), updatedAt: now() },
      });
    } else {
      // aceeași cheie cât timp rezultatul nu e cunoscut; cheie nouă după un răspuns sigur sau altă sumă
      const sameAttempt = OPEN_TRANSFER_STATUSES.includes(row.status) && row.amountCents === amount;
      row = await prisma.orderTransferReversal.update({
        where: { id: row.id },
        data: { status: "INTENT", amountCents: amount, error: null, updatedAt: now(), ...(sameAttempt ? {} : { idempotencyKey: newKey() }) },
      });
    }

    await assertVendorFunds(stripe, current, amount);
    const reversal = await stripe.transfers.createReversal(
      transfer.id,
      { amount, metadata: { ...metadata, vendorId: String(transfer.vendorId || ""), refundOperationId: op.id } },
      { ...STRIPE_CALL, idempotencyKey: row.idempotencyKey }
    );
    await prisma.orderTransferReversal.update({ where: { id: row.id }, data: { status: "SUCCEEDED", stripeReversalId: reversal.id, updatedAt: now() } });
    const reversedCents = Number(reversal.amount || amount);
    await afterReversal({
      prisma, op, transferId: transfer.id, transferAmountCents: Number(current.amount || 0), reversalId: reversal.id, reversedCents,
      totalReversedCents: Number(current.amount_reversed || 0) + reversedCents,
    });
    return { ...base, reversalId: reversal.id, amountCents: reversedCents };
  } catch (error) {
    const [code, status] = isInsufficient(error)
      ? ["vendor_insufficient_funds", "INSUFFICIENT_FUNDS"]
      : error?.code === "vendor_balance_unavailable"
      ? ["vendor_balance_unavailable", "FAILED"]
      : isDefiniteRefusal(error)
      ? ["transfer_reversal_failed", "FAILED"]
      : ["reversal_outcome_unknown", "UNKNOWN"];
    console.error("[order refund] recuperarea de la vânzător a eșuat:", op.orderId, transfer.id, code, describe(error));
    if (row) await prisma.orderTransferReversal.update({ where: { id: row.id }, data: { status, error: describe(error), updatedAt: now() } });
    return { ...base, failed: code, error, amountCents: amount };
  }
}

/** Evidența costurilor după o reversare reușită: datorie de sold insuficient achitată / compensări redeschise. */
async function afterReversal({ prisma, op, transferId, transferAmountCents, reversalId, reversedCents, totalReversedCents }) {
  await safely("recuperarea întârziată", () => settleShortfallByReversal({ prisma, orderRefundId: op.id, stripeTransferId: transferId, reversalId, amountCents: reversedCents }));
  await safely("compensările transferului reversat", async () => {
    const own = await prisma.orderTransfer.findFirst({ where: { stripeTransferId: transferId }, select: { id: true } });
    if (own) await reopenRecoveriesForReversal({ prisma, orderTransferId: own.id, transferAmountCents, totalReversedCents, reversalKey: reversalId });
  });
}

/** Sold insuficient și acoperirea activă: datoria vânzătorului se înregistrează, iar rambursarea continuă. */
async function coverShortfall({ prisma, op, result }) {
  if (result.failed !== "vendor_insufficient_funds" || !coverVendorShortfall()) return false;
  const charge = await safely("datoria vânzătorului", () =>
    recordTransferShortfall({
      prisma, orderRefundId: op.id, orderId: op.orderId, vendorId: result.vendorId, stripeTransferId: result.transferId,
      amountCents: result.amountCents, currency: op.currency, actorUserId: op.actorId,
    })
  );
  // fără evidența datoriei nu se avansează nimic: rambursarea se oprește ca înainte
  return Boolean(charge);
}

/** Întoarce { op, refund } sau { op, failed: cod }. */
async function payClient({ prisma, stripe, op, amountCents, previousBlock, metadata }) {
  // aceeași cheie doar pentru o încercare cu rezultat necunoscut; după un răspuns sigur, cheie nouă
  const newAttempt = op.amountCents !== amountCents || op.stripeRefundId || previousBlock === "client_refund_failed";
  op = await updateRefund(prisma, op, {
    status: "REFUNDING",
    blockCode: null,
    error: null,
    ...(newAttempt ? { amountCents, stripeRefundId: null, idempotencyKey: `order-refund-${op.id}-${randomUUID()}` } : {}),
  });

  let refund;
  try {
    refund = await stripe.refunds.create(
      { charge: op.stripeChargeId, amount: amountCents, metadata: { ...metadata, refundOperationId: op.id } },
      { ...STRIPE_CALL, idempotencyKey: op.idempotencyKey }
    );
  } catch (error) {
    console.error("[order refund] rambursarea clientului a eșuat:", op.orderId, describe(error));
    const failed = isDefiniteRefusal(error) ? "client_refund_failed" : "refund_outcome_unknown";
    return { op: await stopRefund(prisma, op, failed, { error, blocked: failed === "refund_outcome_unknown" }), failed };
  }

  op = await updateRefund(prisma, op, { stripeRefundId: refund.id });
  // webhook-ul rambursării poate scrie înaintea noastră o stare mai nouă: nu o suprascriem
  if (op.status === "REFUNDING") op = await settleRefund(prisma, op, refundStatusOf(refund), refund);
  if (op.status === "PENDING") {
    // un eveniment sosit înainte de salvarea de mai sus nu se mai repetă: citim încă o dată starea
    try {
      const own = ownRefund(op, await listChargeRefunds(stripe, op.stripeChargeId));
      if (own && refundStatusOf(own) !== "PENDING") op = await settleRefund(prisma, op, refundStatusOf(own), own);
    } catch (error) {
      console.warn("[order refund] starea nu a fost recitită:", op.orderId, describe(error));
    }
  }
  return op.status === "BLOCKED" ? { op, failed: "client_refund_failed" } : { op, refund };
}

/* =========================================================
   Rambursarea integrală
========================================================= */

/**
 * Recuperează transferurile de la vânzători, apoi plătește clientul din soldul Artfest. Reluabilă în
 * orice punct. NU modifică livrări, ledger sau stoc.
 *
 * `mode`:
 *   "refund"        - recuperează și rambursează (Admin, anularea clientului);
 *   "platform_only" - rambursează doar dacă vânzătorii nu au primit nimic (plată pe comandă anulată);
 *   "sync"          - doar înregistrează o rambursare făcută deja în Stripe; nu mută bani.
 */
export async function executeFullRefund({ prisma, stripe, orderId: rawOrderId, chargeId, currency, source, actorId = null, metadata = {}, mode = "refund" }) {
  const orderId = String(rawOrderId);
  const done = await prisma.orderRefund.findMany({ where: { orderId, scope: "FULL", status: "SUCCEEDED" } });
  let charge;
  let refunds;
  try {
    charge = await stripe.charges.retrieve(chargeId);
    refunds = await listChargeRefunds(stripe, chargeId);
  } catch (error) {
    console.error("[order refund] verificarea Stripe a eșuat:", orderId, describe(error));
    const code = chargeErrorCode(error);
    return refuse(code === "payment_not_found" ? 409 : 503, code);
  }
  if (charge.disputed && mode !== "sync") return refuse(409, "payment_disputed");
  await settleStaleTransfers({ prisma, stripe, orderId, charge });

  const paidCents = Number(charge.amount_captured ?? charge.amount ?? 0);
  const clientPaidBack = () => refundableCents(charge, refunds) <= 0;

  // rambursată complet anterior: rămân de reluat doar pașii care n-au reușit, fără altă operațiune
  let op = clientPaidBack() ? done.at(-1) : null;
  if (!op) {
    const begun = await beginRefund({ prisma, orderId, chargeId, amountCents: paidCents, currency, scope: "FULL", source, actorId, seenDone: done.map((row) => row.id) });
    if (begun.refused) return refuse(409, begun.refused);
    op = begun.op;
  }
  const finished = op.status === "SUCCEEDED";
  const previousBlock = op.blockCode;
  const stop = async (status, code, { error, blocked = false } = {}) =>
    refuse(status, code, finished ? op : await stopRefund(prisma, op, code, { error, blocked: blocked || clientPaidBack() }));

  if (op.status === "PENDING") {
    const status = refundOperationStatus({ op, charge, refunds });
    if (status && status !== "PENDING") op = await settleRefund(prisma, op, status, ownRefund(op, refunds));
    if (op.status === "BLOCKED") return refuse(409, "client_refund_failed", op);
  }
  const settled = ["PENDING", "SUCCEEDED"].includes(op.status);

  // după rezervare niciun transfer nou nu mai poate porni, deci lista e definitivă
  const inspected = await inspectTransfers({ prisma, stripe, orderId, charge });
  if (inspected.state === "unavailable") return stop(503, "transfers_unavailable");
  if (inspected.state === "ambiguous") {
    console.warn("[order refund] transferuri neclare:", orderId, JSON.stringify(inspected.issues));
    return stop(409, "transfers_ambiguous", { error: inspected.issues.map((i) => `${i.code}:${i.transferId || ""}`).join(", ") });
  }
  if (mode !== "refund" && inspected.transfers.some((t) => t.remainingCents > 0)) return stop(409, "vendor_recovery_needed");

  if (!settled && inspected.transfers.length) op = await updateRefund(prisma, op, { status: "RECOVERING", error: null });

  const reversals = [];
  for (const transfer of inspected.transfers) {
    const result = await recoverTransfer({ prisma, stripe, op, transfer, metadata });
    if (result.failed && (await coverShortfall({ prisma, op, result }))) {
      reversals.push({ ...result, covered: true });
      continue;
    }
    if (result.failed) return { ...(await stop(409, result.failed, { error: result.error, blocked: true })), reversals };
    reversals.push(result);
  }

  // suma rămasă se recitește: între timp se putea rambursa manual din Dashboard
  try {
    refunds = await listChargeRefunds(stripe, chargeId);
    charge = await stripe.charges.retrieve(chargeId);
  } catch (error) {
    return { ...(await stop(503, "stripe_unavailable", { error })), reversals };
  }

  const remaining = refundableCents(charge, refunds);
  let refund = null;
  if (remaining > 0 && !settled) {
    if (mode === "sync") return stop(409, "refund_not_confirmed_in_stripe");
    const paid = await payClient({ prisma, stripe, op, amountCents: remaining, previousBlock, metadata });
    if (paid.failed) return { ...refuse(409, paid.failed, paid.op), reversals };
    ({ op, refund } = paid);
  } else if (!settled) {
    op = await settleRefund(prisma, op, refundOperationStatus({ op, charge, refunds }));
  }

  return {
    ok: true,
    op,
    refund,
    reversals,
    alreadyRefunded: !refund,
    refundedCents: refund ? remaining : paidCents,
    pending: op.status === "PENDING",
  };
}

/* =========================================================
   Rambursarea unui retur (parțială)
========================================================= */

/**
 * Un retur = o operațiune cu id fix: o recuperare de la vânzător și o rambursare. `recovered` și
 * `refunded` = ce s-a găsit deja în Stripe pentru acest retur (metadata.returnRequestId).
 */
export async function executeReturnRefund({
  prisma, stripe, orderId, charge, currency, actorId, returnRequestId, transferId, vendorId, amountCents, reversalCents, recovered, refunded, metadata,
}) {
  if (charge.disputed) return refuse(409, "payment_disputed");
  const begun = await beginRefund({
    prisma, orderId, chargeId: charge.id, amountCents, currency, scope: "PARTIAL", source: "ADMIN", actorId, id: `return-${returnRequestId}`,
  });
  if (begun.refused) return refuse(409, begun.refused);
  let op = begun.op;
  const previousBlock = op.blockCode;
  const stop = async (status, code, options) => refuse(status, code, await stopRefund(prisma, op, code, options));

  const inspected = await inspectTransfers({ prisma, stripe, orderId, charge });
  if (inspected.state === "unavailable") return stop(503, "transfers_unavailable", { blocked: Boolean(recovered || refunded) });
  if (inspected.state !== "found" || !inspected.transfers.some((t) => t.id === transferId)) {
    return stop(409, "transfers_ambiguous", { blocked: Boolean(recovered || refunded) });
  }

  let reversal = recovered;
  if (reversalCents > 0 && !reversal) {
    const result = await recoverTransfer({ prisma, stripe, op, transfer: { id: transferId, vendorId }, metadata, amountCents: reversalCents });
    if (result.failed && !(await coverShortfall({ prisma, op, result }))) return stop(409, result.failed, { error: result.error, blocked: true });
    reversal = result.failed ? null : { id: result.reversalId };
  }

  if (refunded) {
    op = await updateRefund(prisma, op, { stripeRefundId: refunded.id });
    op = await settleRefund(prisma, op, refundStatusOf(refunded), refunded);
    return { ok: true, op, reversal, refund: refunded };
  }
  const paid = await payClient({ prisma, stripe, op, amountCents, previousBlock, metadata });
  if (paid.failed) return refuse(409, paid.failed, paid.op);
  return { ok: true, op: paid.op, reversal, refund: paid.refund, isNewRefund: true };
}
