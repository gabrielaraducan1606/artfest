// backend/src/services/refundLedger.js
//
// Rambursările din ledger (REFUND): integrale și PARȚIALE, pentru vânzător, influencer și referral.
//
// Un REFUND are shipmentId null; leagă expedierea prin meta.refShipmentId. Pot exista mai multe
// pe aceeași expediere: câte unul pentru fiecare retur parțial (meta.returnRequestId, meta.partial
// = true), apoi cel care închide restul. Cine citește ledger-ul le însumează (sumRefundsByShipment).
//
// Calculul parțial NU folosește planul, campania sau TVA-ul de azi: împarte sumele din SALE pe
// liniile expedierii, după snapshot-ul de la plasare. Fiecare retur se calculează cumulativ, deci
// suma retururilor parțiale e exact vânzarea, fără diferențe de rotunjire.
//
// Duplicate: id determinist (cheia primară) pe retur / expediere + expedierea blocată în tranzacție.

import { classifyShipmentCommissionItems, isReferralCollectionItem, collectionReferralItems } from "./shipmentCommissionGroups.js";

const cents = (value) => Math.round(Number(value || 0) * 100);
const money = (value) => (value === 0 ? 0 : value / 100);
const sum = (values) => values.reduce((total, value) => total + value, 0);

export const refundIdForShipment = (shipmentId) => `refund_${shipmentId}`;
export const refundIdForReturn = (returnRequestId) => `refund_ret_${returnRequestId}`;

const AMOUNT_FIELDS = [
  "itemsNet", "commissionNet", "vendorNet",
  "eligibleItemsNet", "artfestCommissionNet", "earningNet",
];

/** Map(shipmentId -> totalul REFUND-urilor, cu isFull); acceptă rânduri din oricare dintre cele 3 ledgere. */
export function sumRefundsByShipment(entries = []) {
  const byShipment = new Map();

  for (const entry of entries) {
    const shipmentId = entry?.meta?.refShipmentId;
    if (!shipmentId || (entry.type && entry.type !== "REFUND")) continue;

    const total = byShipment.get(shipmentId) || { isFull: false, count: 0 };
    for (const field of AMOUNT_FIELDS) {
      if (entry[field] != null) total[field] = money(cents(total[field]) + cents(entry[field]));
    }
    total.isFull = total.isFull || !entry.meta.partial;
    total.count += 1;
    byShipment.set(shipmentId, total);
  }

  return byShipment;
}

/** REFUND-urile unei vânzări (aceeași comandă), în oricare dintre cele 3 ledgere. */
export async function findRefundsForSale(ledgerModel, sale, shipmentId) {
  const entries = await ledgerModel.findMany({
    where: { type: "REFUND", ...(sale.orderId ? { orderId: sale.orderId } : {}) },
  });
  return entries.filter((e) => e?.meta?.refShipmentId === shipmentId);
}

export async function loadRefundTotal(ledgerModel, sale, shipmentId) {
  return sumRefundsByShipment(await findRefundsForSale(ledgerModel, sale, shipmentId)).get(shipmentId) || null;
}

/* =========================================================
   Împărțirea vânzării pe linii
========================================================= */

export class PartialRefundError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

// cea mai mare linie preia diferența de rotunjire; o diferență mai mare = calculul nu corespunde vânzării
function fitToTotal(values, total) {
  const rounded = values.map((v) => Math.round(v));
  const difference = total - sum(rounded);
  if (Math.abs(difference) > values.length + 1) return null;
  const largest = values.reduce((best, v, i) => (Math.abs(v) > Math.abs(values[best]) ? i : best), 0);
  rounded[largest] += difference;
  return rounded;
}

const unclear = () =>
  new PartialRefundError(
    "historical_commission_unclear",
    "Comisionul pe produs nu poate fi determinat în siguranță pentru această comandă. Corecția se stabilește manual."
  );

/**
 * Cât din vânzare (SALE) revine fiecărei linii, în bani.
 *  - cu snapshot: procentul, reducerile și TVA-ul fixate la plasare;
 *  - fără snapshot: doar când împărțirea e sigură (o linie sau un singur procent, fără reducere Artfest).
 */
export function splitSaleByLine({ sale, shipment, items, snapshotEarning = null }) {
  const paid = items.map((i) => cents(Number(i.price || 0) * Number(i.qty || 0)));
  const paidTotal = sum(paid);
  const itemsTotal = cents(sale.itemsNet);
  const commissionTotal = cents(sale.commissionNet);

  let commission;

  if (items.length === 1) {
    commission = [commissionTotal];
  } else if (
    snapshotEarning &&
    // "full": formula de mai jos e exact regula fixată la plasare. "capped" (comutatorul
    // ARTFEST_DISCOUNT_FULL_COVERAGE_ENABLED oprit): aceeași formulă e exactă doar fără reducere Artfest
    // (termenul ei e 0); cu reducere Artfest sub "capped" împărțirea nu e sigură -> ramura prudentă de mai jos.
    (snapshotEarning.platformDiscountRule === "full" || !items.some((i) => Number(i.platformDiscountAmount || 0) > 0))
  ) {
    const vat = 1 + Number(snapshotEarning.vatRate || 0) / 100;
    const bpsByItem = new Map();
    const groups = classifyShipmentCommissionItems({
      shipment,
      items,
      baseCommissionBps: snapshotEarning.planCommissionBps,
      // politica unică: returul folosește același procent unic fixat la plasare
      flat: Boolean(snapshotEarning.commissionFlat),
      campaignEligibilityInfo: {
        scope: "SELECTED_PRODUCTS",
        selectedProductIds: new Set(snapshotEarning.campaignProductIds || []),
      },
    });
    for (const group of groups) for (const item of group.items) bpsByItem.set(item, group.commissionBps / 10000);

    commission = fitToTotal(
      items.map((item, i) => {
        const rate = bpsByItem.get(item);
        const artfestDiscount = cents(item.platformDiscountAmount);
        return (paid[i] * rate - artfestDiscount * (1 - rate)) / vat;
      }),
      commissionTotal
    );
  } else {
    const meta = sale.meta || {};
    const uniform = !(snapshotEarning?.isMixedCommission ?? meta.isMixedCommission);
    if (!uniform || items.some((i) => Number(i.platformDiscountAmount || 0) > 0) || !paidTotal) throw unclear();
    commission = fitToTotal(paid.map((p) => (commissionTotal * p) / paidTotal), commissionTotal);
  }

  const itemsNet = fitToTotal(paid.map((p) => (paidTotal ? (itemsTotal * p) / paidTotal : 0)), itemsTotal);
  if (!commission || !itemsNet) throw unclear();

  return items.map((item, i) => ({
    shipmentItemId: item.id,
    qty: Number(item.qty || 0),
    paid: paid[i],
    itemsNet: itemsNet[i],
    commission: commission[i],
    isReferral: isReferralCollectionItem(item, shipment),
  }));
}

/** Cantitatea returnată pe linie, din mai multe retururi, plafonată la cât s-a livrat. */
export function returnedQuantities(lines, returns) {
  const requested = new Map();
  for (const item of returns.flatMap((r) => r.items || [])) {
    if (!item.shipmentItemId || !lines.some((l) => (l.shipmentItemId ?? l.id) === item.shipmentItemId)) {
      throw new PartialRefundError("return_items_unmatched", "Returul conține produse care nu pot fi legate de colet.");
    }
    requested.set(item.shipmentItemId, (requested.get(item.shipmentItemId) || 0) + Math.max(0, Number(item.qty || 0)));
  }
  return lines.map((l) => Math.min(Number(l.qty || 0), requested.get(l.shipmentItemId ?? l.id) || 0));
}

const portion = (lines, quantities, field) =>
  sum(lines.map((l, i) => (l.qty ? Math.round((l[field] * quantities[i]) / l.qty) : 0)));

/** Suma plătită de client pentru produsele returnate (bani), fără transport. */
export function paidForReturn({ items, returnsBefore, returnRequest }) {
  const lines = items.map((i) => ({ shipmentItemId: i.id, qty: Number(i.qty || 0), paid: cents(Number(i.price || 0) * Number(i.qty || 0)) }));
  return (
    portion(lines, returnedQuantities(lines, [...returnsBefore, returnRequest]), "paid") -
    portion(lines, returnedQuantities(lines, returnsBefore), "paid")
  );
}

/* =========================================================
   Scriere
========================================================= */

// baza: cât din comisionul Artfest e acoperit de promotor (colecție = doar liniile din colecție)
async function refundPromoter({ model, ownerField, shipmentId, lines, quantities, useReferralLines, data }) {
  const sale = await model.findUnique({ where: { shipmentId } });
  if (!sale) return null;

  const base = useReferralLines ? lines.map((l) => (l.isReferral ? l : { ...l, itemsNet: 0, commission: 0 })) : lines;
  const before = sumRefundsByShipment(await findRefundsForSale(model, sale, shipmentId)).get(shipmentId);
  const left = (field) => cents(sale[field]) + cents(before?.[field]);

  const isLast = !data.meta.partial;
  const itemsLeft = isLast ? 0 : Math.max(0, sum(base.map((l) => l.itemsNet)) - portion(base, quantities, "itemsNet"));
  // comisionul rămas nu poate crește peste cel deja remunerat și nici sub zero
  const commissionLeft = isLast ? 0 : Math.max(0, sum(base.map((l) => l.commission)) - portion(base, quantities, "commission"));
  const commission = Math.min(left("artfestCommissionNet"), commissionLeft);
  const earning = Math.min(left("earningNet"), Math.round((commission * Number(sale.commissionBpsSnapshot || 0)) / 10000));

  return model.create({
    data: {
      ...data,
      [ownerField]: sale[ownerField],
      orderId: sale.orderId,
      currency: sale.currency,
      commissionBpsSnapshot: sale.commissionBpsSnapshot,
      eligibleItemsNet: money(Math.min(left("eligibleItemsNet"), itemsLeft) - left("eligibleItemsNet")),
      artfestCommissionNet: money(commission - left("artfestCommissionNet")),
      earningNet: money(earning - left("earningNet")),
    },
  });
}

/**
 * Ce e de corectat pe o expediere: retururile PRIMITE (CLOSED), fără REFUND. Doar citiri; aruncă
 * PartialRefundError dacă sumele nu pot fi stabilite (de apelat înainte de a muta bani).
 */
export async function loadReturnRefundPlan(db, { shipmentId, onlyReturnIds = null }) {
  const [shipment, sale, returns, snapshot] = await Promise.all([
    db.shipment.findUnique({ where: { id: shipmentId }, include: { items: { orderBy: { id: "asc" } } } }),
    db.vendorEarningEntry.findUnique({ where: { shipmentId } }),
    db.returnRequest.findMany({
      where: { originalShipmentId: shipmentId, status: "CLOSED" },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      include: { items: true },
    }),
    db.shipmentCommissionSnapshot?.findUnique({ where: { shipmentId } }),
  ]);
  if (!sale) throw new PartialRefundError("no_sale_to_correct", "Nu există vânzare înregistrată pentru acest colet.");

  const refunds = await findRefundsForSale(db.vendorEarningEntry, sale, shipmentId);
  if (refunds.some((r) => !r.meta.partial)) return { shipment, sale, done: returns, pending: [], lines: [] };

  const correctedIds = new Set(refunds.map((r) => r.meta.returnRequestId));
  const done = returns.filter((r) => correctedIds.has(r.id));
  const pending = returns.filter((r) => !correctedIds.has(r.id) && (!onlyReturnIds || onlyReturnIds.includes(r.id)));
  const lines = splitSaleByLine({ sale, shipment, items: shipment.items, snapshotEarning: snapshot?.earning });
  returnedQuantities(lines, [...done, ...pending]); // produse nelegate de colet -> eroare

  return { shipment, sale, done, pending, lines };
}

/**
 * Corecția comisionului pentru retururile primite și necorectate ale unei expedieri: câte un REFUND
 * per retur. De apelat într-o tranzacție; vânzarea originală nu se modifică.
 * @returns {Promise<{ created: object[], isFull: boolean }>}
 */
export async function recordReturnRefunds(tx, { shipmentId, onlyReturnIds = null }) {
  await tx.$queryRaw`SELECT "id" FROM "Shipment" WHERE "id" = ${shipmentId} FOR UPDATE`;

  const { shipment, sale, done, pending, lines } = await loadReturnRefundPlan(tx, { shipmentId, onlyReturnIds });
  // referral din colecție: remunerația e doar pe liniile ei (aceeași regulă ca la vânzare)
  const useReferralLines = Boolean(collectionReferralItems({ shipment, items: shipment.items }));

  const created = [];
  let isFull = false;

  for (const returnRequest of pending) {
    const before = returnedQuantities(lines, done);
    const quantities = returnedQuantities(lines, [...done, returnRequest]);
    isFull = quantities.every((q, i) => q >= lines[i].qty);
    const part = (field) => portion(lines, quantities, field) - portion(lines, before, field);

    const itemsNet = part("itemsNet");
    const commission = part("commission");

    const data = {
      id: refundIdForReturn(returnRequest.id),
      shipmentId: null,
      type: "REFUND",
      occurredAt: new Date(),
      meta: {
        refShipmentId: shipmentId,
        source: "return_request",
        returnRequestId: returnRequest.id,
        partial: !isFull,
        lines: lines
          .map((l, i) => ({ shipmentItemId: l.shipmentItemId, qty: quantities[i] - before[i] }))
          .filter((l) => l.qty > 0),
      },
    };

    created.push(
      await tx.vendorEarningEntry.create({
        data: {
          ...data,
          vendorId: sale.vendorId,
          orderId: sale.orderId,
          currency: sale.currency,
          itemsNet: money(-itemsNet),
          commissionNet: money(-commission),
          vendorNet: money(commission - itemsNet),
        },
      })
    );

    const promoter = { shipmentId, lines, quantities, data };
    await refundPromoter({ ...promoter, model: tx.influencerEarningEntry, ownerField: "influencerId", useReferralLines: false });
    await refundPromoter({ ...promoter, model: tx.vendorReferralEarningEntry, ownerField: "referrerVendorId", useReferralLines });

    done.push(returnRequest);
  }

  // tot coletul s-a întors, din mai multe retururi: aceeași stare ca la returul integral
  if (isFull && shipment.status === "DELIVERED") {
    await tx.shipment.update({ where: { id: shipmentId }, data: { status: "RETURNED", returnedAt: new Date() } });
  }

  return { created, isFull };
}
