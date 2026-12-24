// src/services/vendorCosts.js
//
// Evidența costurilor nerecuperabile per vânzător (migrația 20261221120000_vendor_cost_ledger).
//
//  - Cost REAL, o singură dată: taxa Stripe pe care Stripe NU o returnează la o rambursare (integrală:
//    toată taxa alocată vânzătorului; parțială: partea proporțională cu suma rambursată), plus suma unui
//    transfer pe care vânzătorul nu a mai putut-o returna (sold insuficient). Taxa alocată vine din
//    ledger-ul vânzării (meta.stripeFeeAllocated / meta.gross, scrise de cardSaleLedger la plată).
//  - Plafon: totalul taxelor înregistrate pentru o comandă și un vânzător nu depășește taxa alocată lui.
//  - Responsabilul: NEDETERMINAT până la decizia Adminului (sau până la o sursă fără echivoc). Un cost
//    nedeterminat nu se recuperează niciodată automat.
//  - Cine suportă costul (costBearer) se calculează din regula comercială VERSIONATĂ. Regula curentă e o
//    ciornă neaprobată: costul se arată, dar rămâne RECORDED (nimic datorat) până la aprobare.
//  - Recuperarea efectivă (compensarea din transferurile viitoare) e OPRITĂ: cere VENDOR_COST_RECOVERY_ENABLED
//    și o regulă aprobată în cod. Nu atinge niciodată rambursarea clientului.
//  - Fiecare schimbare are un eveniment în VendorCostEvent (istoric).
//
// Înregistrarea nu blochează niciodată o rambursare: erorile (de ex. migrația neaplicată) se scriu în jurnal.

import { prisma as defaultPrisma } from "../db.js";

export const COST_KINDS = Object.freeze({
  STRIPE_FEE_LOST: "STRIPE_FEE_LOST",
  TRANSFER_NOT_RECOVERED: "TRANSFER_NOT_RECOVERED",
  // curierat (contul Sameday al Artfest): sume din borderoul facturii / AWB, nu tarife stabilite de noi
  COURIER_RETURN: "COURIER_RETURN", // returul unui colet refuzat / nelivrat
  COURIER_SURCHARGE: "COURIER_SURCHARGE", // greutate / km suplimentari, taxa de ramburs
  COURIER_ADVANCED: "COURIER_ADVANCED", // AWB pe contul Artfest, transportul a ajuns la furnizor (plată card)
});

const COURIER_KINDS = new Set(["COURIER_RETURN", "COURIER_SURCHARGE", "COURIER_ADVANCED"]);

export const RESPONSIBLE_PARTIES = Object.freeze(["VENDOR", "CUSTOMER", "ARTFEST", "PAYMENT_PROVIDER", "UNDETERMINED"]);

/*
 * Reguli comerciale versionate: partea responsabilă -> cine suportă costul.
 * Direcția aprobată (2026-12-21): vânzătorul suportă costurile comerciale nerecuperabile ale magazinului său,
 * inclusiv la anulările / retragerile cumpărătorului; erorile Artfest rămân la Artfest; nedeterminat -> nimeni
 * (fără deducere). `approved: false` până la aprobarea regulilor contractuale și fiscale.
 */
export const COST_RULES = Object.freeze({
  "2027-03-costs-draft": Object.freeze({
    approved: false,
    bearerByParty: Object.freeze({
      VENDOR: "VENDOR",
      CUSTOMER: "VENDOR",
      ARTFEST: "ARTFEST",
      PAYMENT_PROVIDER: "ARTFEST",
      UNDETERMINED: null,
    }),
  }),
});
export const CURRENT_COST_RULE_VERSION = "2027-03-costs-draft";

/**
 * Evidența pornește doar după aplicarea migrației (VENDOR_COST_TRACKING_ENABLED=true), ca un deploy înaintea
 * migrației să nu încerce scrieri în tabele inexistente.
 */
export const costTrackingEnabled = (env = process.env) => String(env.VENDOR_COST_TRACKING_ENABLED || "").trim().toLowerCase() === "true";

export function costRecoveryConfig(env = process.env, ruleVersion = CURRENT_COST_RULE_VERSION) {
  const rule = COST_RULES[ruleVersion];
  const flag = String(env.VENDOR_COST_RECOVERY_ENABLED || "").trim().toLowerCase() === "true";
  return { enabled: Boolean(flag && rule?.approved && costTrackingEnabled(env)), ruleVersion, ruleApproved: Boolean(rule?.approved) };
}

/** Cine suportă costul după regulă (VENDOR | ARTFEST | null) și statusul rezultat, fără recuperări. */
export function bearerAndStatus({ responsibleParty, ruleVersion = CURRENT_COST_RULE_VERSION, recoveredCents = 0, amountCents = 0 }) {
  const rule = COST_RULES[ruleVersion];
  const bearer = rule?.bearerByParty?.[responsibleParty] ?? null;
  if (bearer === "ARTFEST") return { costBearer: bearer, status: "ARTFEST_BORNE" };
  if (bearer !== "VENDOR" || !rule?.approved) return { costBearer: bearer, status: "RECORDED" };
  return { costBearer: bearer, status: recoveryStatus(recoveredCents, amountCents) };
}

const recoveryStatus = (recovered, amount) => (recovered <= 0 ? "RECOVERABLE" : recovered >= amount ? "RECOVERED" : "PARTIALLY_RECOVERED");

/** Responsabilul fără echivoc dedus din sursa rambursării; altfel NEDETERMINAT (decide Adminul). */
export function suggestedResponsibleParty({ source, kind }) {
  if (kind === COST_KINDS.TRANSFER_NOT_RECOVERED) return "VENDOR"; // vânzătorul păstrează bani ai unei comenzi rambursate
  if (String(source || "").toUpperCase() === "CUSTOMER") return "CUSTOMER";
  return "UNDETERMINED";
}

/* =========================================================
   Calculul costului real (funcții pure)
========================================================= */

const toCents = (value) => Math.round(Number(value || 0) * 100);

/** Taxa alocată și brutul per vânzător, din rândurile SALE ale comenzii (meta scrisă la plată). */
export function feeAllocationByVendor(saleEntries = []) {
  const out = new Map();
  for (const entry of saleEntries) {
    const meta = entry?.meta || {};
    if (meta.stripeFeeAllocated == null || meta.gross == null) continue;
    const row = out.get(entry.vendorId) || { feeCents: 0, grossCents: 0 };
    row.feeCents += toCents(meta.stripeFeeAllocated);
    row.grossCents += toCents(meta.gross);
    out.set(entry.vendorId, row);
  }
  return out;
}

/**
 * Taxa nerecuperabilă a unei rambursări, pentru un vânzător: integrală -> toată taxa lui; parțială -> taxa ×
 * suma rambursată din partea lui / brutul lui. Plafonată la taxa alocată minus ce s-a înregistrat deja.
 */
export function refundFeeCost({ feeCents, grossCents, scope, refundedCents, alreadyRecordedCents = 0 }) {
  if (!(feeCents > 0)) return 0;
  const raw = scope === "FULL" || !(grossCents > 0) ? feeCents : Math.round((feeCents * Math.min(refundedCents, grossCents)) / grossCents);
  return Math.max(0, Math.min(raw, feeCents - alreadyRecordedCents));
}

/* =========================================================
   Înregistrare (idempotentă)
========================================================= */

const lockOrderRow = (tx, orderId) => tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${String(orderId)} FOR UPDATE`;
const runTx = (prisma, fn) => (typeof prisma.$transaction === "function" ? prisma.$transaction(fn, { maxWait: 10_000, timeout: 30_000 }) : fn(prisma));

/** Creează costul o singură dată (cheia unică); întoarce rândul existent dacă a fost deja înregistrat. */
async function createCharge(tx, data, actorUserId = null) {
  const existing = await tx.vendorCostCharge.findUnique({ where: { idempotencyKey: data.idempotencyKey } });
  if (existing) return { charge: existing, created: false };
  const { costBearer, status } = bearerAndStatus({ responsibleParty: data.responsibleParty, ruleVersion: data.ruleVersion, amountCents: data.amountCents });
  const charge = await tx.vendorCostCharge.create({ data: { ...data, costBearer, status } });
  await tx.vendorCostEvent.create({
    data: { chargeId: charge.id, type: "CREATED", actorUserId, data: { amountCents: charge.amountCents, responsibleParty: charge.responsibleParty, costBearer, status, ruleVersion: charge.ruleVersion } },
  });
  return { charge, created: true };
}

/**
 * Taxa Stripe pierdută la o rambursare REUȘITĂ (integrală sau parțială). Vânzătorii: integrală -> toți cei cu
 * vânzare în ledger; parțială -> vânzătorul ale cărui bani au fost recuperați (OrderTransferReversal), sau
 * `vendorId` dat explicit. Fără alocarea taxei în ledger (comenzi vechi) -> nimic înregistrat.
 */
export async function recordRefundFeeCosts({ prisma = defaultPrisma, orderRefundId, vendorId: explicitVendorId = null }) {
  if (!costTrackingEnabled() || !prisma.vendorCostCharge) return { recorded: [], reason: "tracking_disabled" };
  const op = await prisma.orderRefund.findUnique({ where: { id: String(orderRefundId) } });
  if (!op || op.status !== "SUCCEEDED") return { recorded: [], reason: "refund_not_succeeded" };

  return runTx(prisma, async (tx) => {
    await lockOrderRow(tx, op.orderId);
    const order = await tx.order.findUnique({
      where: { id: op.orderId },
      select: { id: true, salesChannel: true, currency: true, shipments: { select: { vendorId: true, cancelReason: true, cancelReasonNote: true } } },
    });
    const sales = await tx.vendorEarningEntry.findMany({ where: { orderId: op.orderId, type: "SALE" }, select: { vendorId: true, meta: true } });
    const allocation = feeAllocationByVendor(sales);

    let vendorIds = [...allocation.keys()];
    if (op.scope !== "FULL") {
      if (explicitVendorId) vendorIds = [String(explicitVendorId)];
      else {
        const reversals = await tx.orderTransferReversal.findMany({ where: { refundId: op.id }, select: { stripeTransferId: true } });
        const transfers = reversals.length
          ? await tx.orderTransfer.findMany({ where: { stripeTransferId: { in: reversals.map((r) => r.stripeTransferId) } }, select: { vendorId: true } })
          : [];
        vendorIds = [...new Set(transfers.map((t) => t.vendorId))];
        // rambursare parțială fără reversare (ex. din Dashboard): neechivoc doar cu un singur vânzător
        if (!vendorIds.length && allocation.size === 1) vendorIds = [...allocation.keys()];
      }
      if (vendorIds.length !== 1) return { recorded: [], reason: "partial_vendor_unknown" };
    }

    const recorded = [];
    for (const vendorId of vendorIds) {
      const alloc = allocation.get(vendorId);
      if (!alloc) continue;
      const previous = await tx.vendorCostCharge.aggregate({
        where: { orderId: op.orderId, vendorId, kind: COST_KINDS.STRIPE_FEE_LOST, NOT: { orderRefundId: op.id } },
        _sum: { amountCents: true },
      });
      const amountCents = refundFeeCost({
        feeCents: alloc.feeCents,
        grossCents: alloc.grossCents,
        scope: op.scope,
        refundedCents: op.amountCents,
        alreadyRecordedCents: Number(previous._sum.amountCents || 0),
      });
      if (!(amountCents > 0)) continue;
      const shipment = order.shipments.find((s) => s.vendorId === vendorId && s.cancelReason) || null;
      const { charge, created } = await createCharge(tx, {
        vendorId,
        orderId: op.orderId,
        orderRefundId: op.id,
        salesChannel: order.salesChannel || null,
        kind: COST_KINDS.STRIPE_FEE_LOST,
        refundScope: op.scope,
        reasonCode: op.scope === "FULL" ? shipment?.cancelReason || "refund" : "return_refund",
        reasonNote: shipment?.cancelReasonNote || null,
        responsibleParty: suggestedResponsibleParty({ source: op.source, kind: COST_KINDS.STRIPE_FEE_LOST }),
        amountCents,
        currency: String(op.currency || order.currency || "RON").toUpperCase(),
        ruleVersion: CURRENT_COST_RULE_VERSION,
        idempotencyKey: `fee:${op.id}:${vendorId}`,
        basis: { feeAllocatedCents: alloc.feeCents, vendorGrossCents: alloc.grossCents, refundedCents: op.amountCents, scope: op.scope },
      }, op.actorId);
      if (created) recorded.push(charge);
    }
    return { recorded };
  });
}

/**
 * Suma unui transfer pe care vânzătorul nu a putut-o returna (sold insuficient) la o rambursare: clientul e
 * rambursat oricum, suma rămâne datorată de vânzător. O singură dată per rambursare și transfer.
 */
export async function recordTransferShortfall({ prisma = defaultPrisma, orderRefundId, orderId, vendorId, stripeTransferId, amountCents, currency = "RON", actorUserId = null }) {
  if (!(amountCents > 0) || !costTrackingEnabled() || !prisma.vendorCostCharge) return null;
  return runTx(prisma, async (tx) => {
    await lockOrderRow(tx, orderId);
    const order = await tx.order.findUnique({ where: { id: String(orderId) }, select: { salesChannel: true } });
    const { charge } = await createCharge(tx, {
      vendorId: String(vendorId),
      orderId: String(orderId),
      orderRefundId: String(orderRefundId),
      salesChannel: order?.salesChannel || null,
      kind: COST_KINDS.TRANSFER_NOT_RECOVERED,
      reasonCode: "vendor_insufficient_funds",
      reasonNote: `Transferul ${stripeTransferId} nu a putut fi recuperat (sold insuficient). Clientul a fost rambursat de Artfest.`,
      responsibleParty: suggestedResponsibleParty({ kind: COST_KINDS.TRANSFER_NOT_RECOVERED }),
      amountCents,
      currency: String(currency).toUpperCase(),
      ruleVersion: CURRENT_COST_RULE_VERSION,
      idempotencyKey: `shortfall:${orderRefundId}:${stripeTransferId}`,
      basis: { stripeTransferId, attemptedReversalCents: amountCents },
    }, actorUserId);
    return charge;
  });
}

/**
 * O reversare reușită ULTERIOR pentru un transfer rămas nerecuperat (reluarea rambursării): suma recuperată
 * scade datoria vânzătorului. Idempotent pe reversare.
 */
export async function settleShortfallByReversal({ prisma = defaultPrisma, orderRefundId, stripeTransferId, reversalId, amountCents }) {
  if (!(amountCents > 0) || !reversalId || !costTrackingEnabled() || !prisma.vendorCostCharge) return null;
  return runTx(prisma, async (tx) => {
    const charge = await tx.vendorCostCharge.findUnique({ where: { idempotencyKey: `shortfall:${orderRefundId}:${stripeTransferId}` } });
    if (!charge) return null;
    await lockOrderRow(tx, charge.orderId);
    return addRecovery(tx, charge, { amountCents, sourceKey: `late-reversal:${reversalId}`, note: `Recuperat prin reversarea ${reversalId}` });
  });
}

/**
 * Un cost de curierat plătit de Artfest pentru expedierea unui furnizor, o singură dată per sursă (ex.
 * `courier-return:<awbId>`, `courier-invoice:<factură>:<awb>`). Responsabilul rămâne NEDETERMINAT până la
 * decizia Admin; regula ciornă nu face nimic datorat. Doar evidență: nicio reținere.
 */
export async function recordCourierCost({ prisma = defaultPrisma, kind, vendorId, orderId, amountCents, idempotencyKey, salesChannel = null, reasonNote = null, basis = null, currency = "RON" }) {
  if (!COURIER_KINDS.has(kind)) throw new VendorCostError("invalid_cost_kind", 400);
  if (!costTrackingEnabled() || !prisma.vendorCostCharge || !(Number.isSafeInteger(amountCents) && amountCents > 0) || !idempotencyKey) return null;
  return runTx(prisma, async (tx) => {
    await lockOrderRow(tx, orderId);
    const { charge } = await createCharge(tx, {
      vendorId: String(vendorId), orderId: String(orderId), salesChannel, kind, reasonCode: kind.toLowerCase(),
      reasonNote: reasonNote ? String(reasonNote).slice(0, 1000) : null, responsibleParty: "UNDETERMINED", amountCents,
      currency: String(currency).toUpperCase(), ruleVersion: CURRENT_COST_RULE_VERSION, idempotencyKey: String(idempotencyKey).slice(0, 255), basis,
    });
    return charge;
  });
}

/* =========================================================
   Recuperări (compensări) - plafonate la cost, idempotente
========================================================= */

async function addRecovery(tx, charge, { amountCents, sourceKey, orderTransferId = null, note = null, actorUserId = null }) {
  const existing = await tx.vendorCostRecovery.findUnique({ where: { sourceKey } });
  if (existing) return { recovery: existing, applied: 0 };
  const fresh = await tx.vendorCostCharge.findUnique({ where: { id: charge.id } });
  const room = amountCents > 0 ? fresh.amountCents - fresh.recoveredCents : fresh.recoveredCents;
  const applied = Math.sign(amountCents) * Math.min(Math.abs(amountCents), Math.max(0, room));
  if (!applied) return { recovery: null, applied: 0 };
  const recovery = await tx.vendorCostRecovery.create({ data: { chargeId: charge.id, orderTransferId, amountCents: applied, sourceKey, note } });
  const recoveredCents = fresh.recoveredCents + applied;
  const status = ["WAIVED", "DISPUTED", "ARTFEST_BORNE"].includes(fresh.status) ? fresh.status : recoveryStatus(recoveredCents, fresh.amountCents);
  await tx.vendorCostCharge.update({ where: { id: charge.id }, data: { recoveredCents, status } });
  await tx.vendorCostEvent.create({
    data: { chargeId: charge.id, type: applied > 0 ? "RECOVERED" : "RECOVERY_REVERSED", actorUserId, data: { amountCents: applied, sourceKey, orderTransferId, recoveredCents, status } },
  });
  return { recovery, applied };
}

/**
 * Compensarea din transferul unui vânzător (doar cu recuperarea ACTIVĂ): costurile datorate (RECOVERABLE /
 * PARTIALLY_RECOVERED), în ordinea vechimii, cel mult `maxCents`. Se apelează în tranzacția care creează
 * transferul (comanda blocată), o singură dată per transfer: cheia (transfer, cost) e unică.
 */
export async function applyCostRecovery(tx, { vendorId, orderTransferId, maxCents, config = costRecoveryConfig() }) {
  if (!config.enabled || !(maxCents > 0)) return 0;
  const ids = await tx.$queryRaw`
    SELECT "id" FROM "VendorCostCharge"
    WHERE "vendorId" = ${String(vendorId)} AND "status" IN ('RECOVERABLE', 'PARTIALLY_RECOVERED') AND "costBearer" = 'VENDOR'
    ORDER BY "createdAt" ASC FOR UPDATE`;
  let total = 0;
  for (const { id } of ids) {
    if (total >= maxCents) break;
    const charge = await tx.vendorCostCharge.findUnique({ where: { id } });
    const remaining = charge.amountCents - charge.recoveredCents;
    if (remaining <= 0 || charge.responsibleParty === "UNDETERMINED") continue;
    const { applied } = await addRecovery(tx, charge, {
      amountCents: Math.min(remaining, maxCents - total),
      sourceKey: `transfer:${orderTransferId}:${charge.id}`,
      orderTransferId,
      note: "Compensat din transferul către vânzător",
    });
    total += applied;
  }
  return total;
}

/** Suma compensată NET dintr-un transfer (reluarea unui transfer folosește exact aceeași sumă). */
export async function recoveredFromTransfer(tx, orderTransferId) {
  const sum = await tx.vendorCostRecovery.aggregate({ where: { orderTransferId }, _sum: { amountCents: true } });
  return Number(sum._sum.amountCents || 0);
}

/**
 * Transfer reversat (cumulat `totalReversedCents` din `transferAmountCents`) după ce din el s-au compensat
 * costuri: compensarea se anulează proporțional (vânzătorul a returnat doar suma primită, deci costul compensat
 * redevine datorat). Calcul pe totalul cumulat => corect și la reversări parțiale repetate; idempotent per cheie.
 * Transfer neexecutat niciodată: totalReversedCents = transferAmountCents (anulare integrală).
 */
export async function reopenRecoveriesForReversal({ prisma = defaultPrisma, orderTransferId, transferAmountCents, totalReversedCents, reversalKey }) {
  if (!(totalReversedCents > 0) || !(transferAmountCents > 0) || !costTrackingEnabled() || !prisma.vendorCostRecovery) return 0;
  return runTx(prisma, async (tx) => {
    const rows = await tx.vendorCostRecovery.findMany({ where: { orderTransferId }, include: { charge: true } });
    const byCharge = new Map();
    for (const r of rows) {
      const e = byCharge.get(r.chargeId) || { charge: r.charge, positive: 0, reopened: 0 };
      if (r.amountCents > 0) e.positive += r.amountCents;
      else e.reopened += -r.amountCents;
      byCharge.set(r.chargeId, e);
    }
    const ratio = Math.min(totalReversedCents, transferAmountCents) / transferAmountCents;
    let reopened = 0;
    for (const [chargeId, e] of byCharge) {
      const delta = Math.round(e.positive * ratio) - e.reopened;
      if (delta <= 0) continue;
      await lockOrderRow(tx, e.charge.orderId);
      const { applied } = await addRecovery(tx, e.charge, {
        amountCents: -delta,
        sourceKey: `reopen:${reversalKey}:${chargeId}`,
        orderTransferId,
        note: "Compensare anulată: transferul a fost reversat sau nu a fost executat",
      });
      reopened += -applied;
    }
    return reopened;
  });
}

/** Rambursare reușită: compensările din transferuri care nu au plecat niciodată (FAILED, fără id Stripe) se anulează. */
export async function releaseRecoveriesOfUnsentTransfers({ prisma = defaultPrisma, orderId }) {
  if (!costTrackingEnabled() || !prisma.vendorCostRecovery) return 0;
  const unsent = await prisma.orderTransfer.findMany({ where: { orderId: String(orderId), status: "FAILED", stripeTransferId: null }, select: { id: true, amountCents: true } });
  let total = 0;
  for (const t of unsent) {
    const recovered = await recoveredFromTransfer(prisma, t.id);
    if (recovered <= 0) continue;
    total += await reopenRecoveriesForReversal({ prisma, orderTransferId: t.id, transferAmountCents: 1, totalReversedCents: 1, reversalKey: `unsent:${t.id}` });
  }
  return total;
}

/* =========================================================
   Decizii Admin / vânzător (cu istoric)
========================================================= */

export class VendorCostError extends Error {
  constructor(code, status = 409) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

/** Adminul stabilește responsabilul (și motivul). Nu se poate muta de pe vânzător un cost deja recuperat. */
export async function setCostResponsibility({ prisma = defaultPrisma, chargeId, responsibleParty, reasonCode, reasonNote, actorUserId }) {
  if (!RESPONSIBLE_PARTIES.includes(responsibleParty)) throw new VendorCostError("invalid_responsible_party", 400);
  return runTx(prisma, async (tx) => {
    const charge = await tx.vendorCostCharge.findUnique({ where: { id: String(chargeId) } });
    if (!charge) throw new VendorCostError("not_found", 404);
    await lockOrderRow(tx, charge.orderId);
    const next = bearerAndStatus({ responsibleParty, ruleVersion: charge.ruleVersion, recoveredCents: charge.recoveredCents, amountCents: charge.amountCents });
    if (charge.recoveredCents > 0 && next.costBearer !== "VENDOR") throw new VendorCostError("already_recovered");
    const status = charge.status === "DISPUTED" || charge.status === "WAIVED" ? charge.status : next.status;
    const updated = await tx.vendorCostCharge.update({
      where: { id: charge.id },
      data: {
        responsibleParty,
        costBearer: next.costBearer,
        status,
        ...(reasonCode !== undefined ? { reasonCode: reasonCode ? String(reasonCode).slice(0, 64) : null } : {}),
        ...(reasonNote !== undefined ? { reasonNote: reasonNote ? String(reasonNote).slice(0, 1000) : null } : {}),
      },
    });
    await tx.vendorCostEvent.create({
      data: {
        chargeId: charge.id,
        type: "RESPONSIBILITY_SET",
        actorUserId,
        data: { from: { responsibleParty: charge.responsibleParty, costBearer: charge.costBearer, status: charge.status }, to: { responsibleParty, costBearer: next.costBearer, status }, reasonCode, reasonNote },
      },
    });
    return updated;
  });
}

/** Admin: renunță la recuperare (rămâne la Artfest) / închide o contestație; vânzătorul: contestă. */
export async function changeCostStatus({ prisma = defaultPrisma, chargeId, action, note, actorUserId, vendorId = null }) {
  const allowed = { waive: "WAIVED", dispute: "DISPUTED", resolve: null };
  if (!(action in allowed)) throw new VendorCostError("invalid_action", 400);
  return runTx(prisma, async (tx) => {
    const charge = await tx.vendorCostCharge.findUnique({ where: { id: String(chargeId) } });
    if (!charge || (vendorId && charge.vendorId !== vendorId)) throw new VendorCostError("not_found", 404);
    await lockOrderRow(tx, charge.orderId);
    if (action === "dispute" && ["WAIVED", "ARTFEST_BORNE", "RECOVERED"].includes(charge.status)) throw new VendorCostError("not_disputable");
    if (action === "waive" && charge.recoveredCents > 0) throw new VendorCostError("already_recovered");
    const status =
      action === "resolve"
        ? bearerAndStatus({ responsibleParty: charge.responsibleParty, ruleVersion: charge.ruleVersion, recoveredCents: charge.recoveredCents, amountCents: charge.amountCents }).status
        : allowed[action];
    const updated = await tx.vendorCostCharge.update({ where: { id: charge.id }, data: { status } });
    await tx.vendorCostEvent.create({
      data: { chargeId: charge.id, type: action === "waive" ? "WAIVED" : action === "dispute" ? "DISPUTED" : "DISPUTE_RESOLVED", actorUserId, data: { from: charge.status, to: status, note: note ? String(note).slice(0, 1000) : null } },
    });
    return updated;
  });
}

/* =========================================================
   Situația (Admin și vânzător)
========================================================= */

/** Soldul datorat de vânzător = doar costurile pe care le suportă după o regulă APROBATĂ, minus recuperat. */
export function costSummary(charges = []) {
  const sum = (rows, f) => rows.reduce((t, r) => t + f(r), 0);
  const owed = charges.filter((c) => ["RECOVERABLE", "PARTIALLY_RECOVERED"].includes(c.status));
  return {
    recordedCents: sum(charges, (c) => c.amountCents),
    recoveredCents: sum(charges, (c) => c.recoveredCents),
    owedCents: sum(owed, (c) => c.amountCents - c.recoveredCents),
    undeterminedCount: charges.filter((c) => c.responsibleParty === "UNDETERMINED").length,
    disputedCount: charges.filter((c) => c.status === "DISPUTED").length,
  };
}

export async function listVendorCosts({ prisma = defaultPrisma, vendorId = null, status = null, take = 200 }) {
  const charges = await prisma.vendorCostCharge.findMany({
    where: { ...(vendorId ? { vendorId: String(vendorId) } : {}), ...(status ? { status } : {}) },
    orderBy: { createdAt: "desc" },
    take: Math.min(Number(take) || 200, 500),
    include: {
      order: { select: { orderNumber: true } },
      vendor: { select: { displayName: true } },
      events: { orderBy: { createdAt: "asc" }, select: { type: true, createdAt: true, data: true, actorUserId: true } },
    },
  });
  return { charges, summary: costSummary(charges), recovery: costRecoveryConfig() };
}

/** Înregistrarea fără blocare: o eroare (ex. tabela încă inexistentă) nu oprește rambursarea. */
export async function safely(label, fn) {
  try {
    return await fn();
  } catch (error) {
    console.error(`[vendor costs] ${label} nu a putut fi înregistrat:`, error?.code || "", error?.message || error);
    return null;
  }
}
