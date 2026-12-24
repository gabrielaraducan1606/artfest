// src/services/codSettlement.js
//
// Rambursurile (COD) încasate prin contul Sameday al Artfest și decontarea lor către furnizori
// (migrația 20261221140000_cod_settlement_ledger). Comun pentru marketplace, domeniul propriu și comenzile manuale:
// sursa e AWB-ul generat din Artfest (CourierAwb), oricare ar fi canalul comenzii.
//
// Circuitul (varianta B aprobată 2026-12-21):
//   EXPECTED   AWB cu ramburs creat (estimare: suma, produse, transport, avans, comision, cost curier);
//   REPORTED   linia AWB-ului apare într-un borderou Sameday IMPORTAT (raport, nu status de livrare);
//   AVAILABLE  Artfest a confirmat încasarea în bancă a borderoului, cu suma totală egală, iar linia = suma așteptată;
//   SETTLED    inclus într-un decont marcat plătit (plata o face și o înregistrează Adminul - fără transfer automat).
//   MISMATCH / CANCELLED / NOT_COLLECTED: fără decontare automată.
// Livrarea confirmată de curier NU face un ramburs disponibil. O indisponibilitate a curierului sau a reconcilierii
// nu schimbă nimic: se păstrează ultimele date confirmate, nimic nu devine disponibil pe date neverificate.
//
// Sume: transportul plătit de client e reținut de Artfest când factura Sameday o plătește Artfest (AWB pe contul
// Artfest). Comisionul NU se scade: se facturează lunar ca până acum (Model B), aici doar se afișează. Costurile
// (retur, refuz, diferențe) rămân în vendor_cost_ledger (services/vendorCosts.js), cu recuperarea oprită.
//
// TOTUL e OPRIT: COD_SETTLEMENT_ENABLED=true + COD_SETTLEMENT_START_AT (doar AWB-uri create după), regula
// "cod-2027-draft" neaprobată. Comenzile și datele financiare istorice nu sunt modificate.

import crypto from "node:crypto";
import { prisma as defaultPrisma } from "../db.js";

export const COD_RULE_VERSION = "cod-2027-draft";
const LOCK_TX = { maxWait: 10_000, timeout: 30_000 };

export function codSettlementConfig(env = process.env) {
  const enabled = String(env.COD_SETTLEMENT_ENABLED || "").trim().toLowerCase() === "true";
  const raw = env.COD_SETTLEMENT_START_AT ? new Date(env.COD_SETTLEMENT_START_AT) : null;
  const startAt = raw && !Number.isNaN(raw.getTime()) ? raw : null;
  return { enabled: Boolean(enabled && startAt), startAt, ruleVersion: COD_RULE_VERSION };
}

export class CodSettlementError extends Error {
  constructor(code, status = 409, details = null) {
    super(code);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const cents = (value) => Math.round(Number(value || 0) * 100);

/* =========================================================
   Defalcarea unui ramburs (pură)
========================================================= */

/**
 * @param {object} p
 * @param {number} p.codAmount        CourierAwb.codAmount (lei)
 * @param {Array}  p.items            ShipmentItem { price, qty }
 * @param {number} p.shippingPrice    Shipment.price (lei)
 * @param {number} p.depositPaid      avans plătit (lei)
 * @param {number|null} p.commission  comision (lei), informativ
 * @param {{ final?: any, awbReported?: any }} p.carrierCost
 * @param {boolean} p.artfestPaysCourier  AWB pe contul Artfest (factura Sameday o plătește Artfest)
 */
export function codBreakdown({ codAmount, items = [], shippingPrice = 0, depositPaid = 0, commission = null, carrierCost = {}, artfestPaysCourier = true }) {
  const expectedCents = Math.max(0, cents(codAmount));
  const productsCents = items.reduce((t, i) => t + Math.round(Number(i.price || 0) * Number(i.qty || 0) * 100), 0);
  const customerShippingCents = Math.max(0, cents(shippingPrice));
  const final = carrierCost.final != null ? cents(carrierCost.final) : null;
  const reported = carrierCost.awbReported != null ? cents(carrierCost.awbReported) : null;
  // transportul plătit de client acoperă factura curierului plătită de Artfest: nu ajunge la furnizor
  const shippingRetainedCents = artfestPaysCourier ? Math.min(customerShippingCents, expectedCents) : 0;
  return {
    expectedCents,
    productsCents,
    customerShippingCents,
    depositPaidCents: Math.max(0, cents(depositPaid)),
    commissionCents: commission == null ? null : Math.max(0, cents(commission)),
    carrierCostCents: final ?? reported,
    carrierCostSource: final != null ? "SAMEDAY_INVOICE" : reported != null ? "AWB_REPORTED" : null,
    shippingRetainedCents,
    vendorPayableCents: expectedCents - shippingRetainedCents,
  };
}

/* =========================================================
   1. Așteptările (din AWB-urile existente, doar citiri + rânduri noi)
========================================================= */

const AWB_SELECT = {
  id: true, status: true, awbNumber: true, clientReference: true, codAmount: true, createdAt: true, courierAccountId: true,
  shipment: {
    select: {
      id: true, orderId: true, vendorId: true, status: true, direction: true, price: true, depositStatus: true, depositPaidAmount: true,
      items: { select: { price: true, qty: true } },
      delivery: { select: { carrierCostFinal: true, carrierCostAwbReported: true } },
      order: { select: { id: true, paymentMethod: true, salesChannel: true, currency: true } },
    },
  },
};

const FINAL_STATES = ["REPORTED", "AVAILABLE", "MISMATCH", "SETTLED"];

/**
 * Creează așteptarea pentru fiecare AWB cu ramburs creat după START_AT (idempotent: unic pe AWB) și marchează
 * anulările / refuzurile încă neconfirmate. Nu suprascrie nimic confirmat de reconciliere. Doar baza de date.
 */
export async function syncCodCollections({ db = defaultPrisma, config = codSettlementConfig(), commissionOf = defaultCommissionOf } = {}) {
  if (!config.enabled) return { enabled: false, created: 0, updated: 0 };
  const awbs = await db.courierAwb.findMany({
    where: { codAmount: { gt: 0 }, createdAt: { gte: config.startAt }, status: { in: ["CREATED", "CANCELLED"] }, awbNumber: { not: null } },
    select: { ...AWB_SELECT, codCollection: { select: { id: true, status: true } } },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  let created = 0;
  let updated = 0;
  for (const awb of awbs) {
    const s = awb.shipment;
    if (!s || s.direction !== "OUTBOUND" || String(s.order?.paymentMethod || "").toUpperCase() !== "COD") continue;
    const existing = awb.codCollection;
    if (!existing) {
      if (awb.status !== "CREATED") continue;
      const b = codBreakdown({
        codAmount: awb.codAmount,
        items: s.items,
        shippingPrice: s.price,
        depositPaid: s.depositStatus === "PAID" ? s.depositPaidAmount : 0,
        commission: await commissionOf(db, s),
        carrierCost: { final: s.delivery?.carrierCostFinal, awbReported: s.delivery?.carrierCostAwbReported },
        artfestPaysCourier: true, // orice AWB generat din Artfest folosește contul Artfest
      });
      try {
        await db.codCollection.create({
          data: {
            vendorId: s.vendorId, orderId: s.orderId, shipmentId: s.id, courierAwbId: awb.id, awbNumber: awb.awbNumber,
            clientReference: awb.clientReference, salesChannel: s.order?.salesChannel || null, currency: String(s.order?.currency || "RON").toUpperCase(),
            ...b, ruleVersion: config.ruleVersion,
          },
        });
        created += 1;
      } catch (error) {
        if (error?.code !== "P2002") throw error; // creat în paralel: același rând
      }
      continue;
    }
    if (FINAL_STATES.includes(existing.status)) continue;
    const next = awb.status === "CANCELLED" ? "CANCELLED" : ["REFUSED", "RETURNED"].includes(s.status) ? "NOT_COLLECTED" : null;
    if (next && next !== existing.status) {
      const { count } = await db.codCollection.updateMany({ where: { id: existing.id, status: existing.status }, data: { status: next } });
      updated += count;
    }
  }
  return { enabled: true, created, updated };
}

/**
 * Plată cu cardul, transport al furnizorului (fulfillment VENDOR_COURIER / vechi), dar AWB pe contul Artfest:
 * transportul a intrat în transferul către furnizor, iar factura Sameday o plătește Artfest. Costul raportat la
 * AWB se înregistrează în vendor_cost_ledger (COURIER_ADVANCED), o singură dată per AWB, responsabil nestabilit.
 * Doar evidență; costul final (factura) îl înlocuiește ulterior printr-o corecție Admin.
 */
export async function syncCourierAdvancedCosts({ db = defaultPrisma, config = codSettlementConfig(), record = null } = {}) {
  if (!config.enabled) return { enabled: false, recorded: 0 };
  const recordCost = record || (await import("./vendorCosts.js")).recordCourierCost;
  const awbs = await db.courierAwb.findMany({
    where: { status: "CREATED", createdAt: { gte: config.startAt }, awbNumber: { not: null } },
    select: {
      id: true, awbNumber: true,
      shipment: {
        select: {
          id: true, orderId: true, vendorId: true, direction: true, fulfillment: true,
          delivery: { select: { carrierCostAwbReported: true } },
          order: { select: { paymentMethod: true, salesChannel: true, currency: true } },
        },
      },
    },
    take: 500,
  });
  let recorded = 0;
  for (const awb of awbs) {
    const s = awb.shipment;
    if (!s || s.direction !== "OUTBOUND" || s.fulfillment === "ARTFEST_SAMEDAY") continue;
    if (String(s.order?.paymentMethod || "").toUpperCase() !== "CARD") continue;
    const amountCents = s.delivery?.carrierCostAwbReported != null ? cents(s.delivery.carrierCostAwbReported) : 0;
    if (!amountCents) continue;
    const charge = await recordCost({
      prisma: db, kind: "COURIER_ADVANCED", vendorId: s.vendorId, orderId: s.orderId, amountCents, idempotencyKey: `courier-advanced:${awb.id}`,
      salesChannel: s.order?.salesChannel || null, currency: s.order?.currency || "RON",
      reasonNote: `AWB ${awb.awbNumber} pe contul Artfest; transportul încasat de la client a ajuns la furnizor.`,
      basis: { courierAwbId: awb.id, source: "AWB_REPORTED" },
    });
    if (charge) recorded += 1;
  }
  return { enabled: true, recorded };
}

async function defaultCommissionOf(db, shipment) {
  const sale = await db.vendorEarningEntry.findFirst({ where: { shipmentId: shipment.id, type: "SALE" }, select: { commissionNet: true } });
  return sale ? Number(sale.commissionNet) : null;
}

/* =========================================================
   2. Borderourile Sameday (import) - fără coloane presupuse
========================================================= */

/** Sumă din raport: "123,45" / "123.45" / "1.234,50" -> bani; altceva -> null. */
export function parseReportAmount(raw) {
  let t = String(raw ?? "").trim().replace(/\s/g, "");
  if (!t) return null;
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(t)) t = t.replace(/\./g, "").replace(",", ".");
  else if (/^\d+(,\d{1,2})$/.test(t)) t = t.replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  return Math.round(Number(t) * 100);
}

function splitCsvLine(line, delimiter) {
  const out = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1; } else if (ch === '"') quoted = false; else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) { out.push(cur); cur = ""; } else cur += ch;
  }
  out.push(cur);
  return out.map((v) => v.trim());
}

/**
 * CSV-ul Sameday -> linii { awbNumber, amountCents }. Coloanele NU sunt documentate: `mapping` ({ awb, amount },
 * numele exacte ale coloanelor) e obligatoriu și vine de la Admin, după ce Sameday confirmă formatul.
 */
export function parseCodCsv(text, mapping) {
  if (!mapping?.awb || !mapping?.amount) throw new CodSettlementError("csv_mapping_required", 400);
  const rows = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
  if (rows.length < 2) throw new CodSettlementError("csv_empty", 400);
  const delimiter = (rows[0].match(/;/g) || []).length > (rows[0].match(/,/g) || []).length ? ";" : ",";
  const header = splitCsvLine(rows[0], delimiter);
  const ia = header.indexOf(mapping.awb);
  const im = header.indexOf(mapping.amount);
  if (ia < 0 || im < 0) throw new CodSettlementError("csv_columns_not_found", 400, { header });
  return rows.slice(1).map((line, n) => {
    const cols = splitCsvLine(line, delimiter);
    const amountCents = parseReportAmount(cols[im]);
    if (!cols[ia] || amountCents == null) throw new CodSettlementError("csv_invalid_row", 400, { row: n + 2 });
    return { awbNumber: cols[ia], amountCents };
  });
}

/**
 * Importă un borderou (o singură dată per referință). Liniile se potrivesc pe numărul AWB cu așteptările:
 * MATCHED (sumă egală) -> REPORTED; sumă diferită -> MISMATCH; AWB deja raportat -> DUPLICATE; necunoscut ->
 * UNMATCHED. Nimic nu devine disponibil fără confirmarea bancară.
 */
export async function importCodRemittance({ db = defaultPrisma, reference, transferredAt = null, lines, source = "MANUAL_JSON", actorId = null, config = codSettlementConfig() }) {
  if (!config.enabled) throw new CodSettlementError("cod_settlement_disabled");
  const ref = String(reference || "").trim().slice(0, 120);
  if (!ref) throw new CodSettlementError("remittance_reference_required", 400);
  if (!Array.isArray(lines) || !lines.length) throw new CodSettlementError("remittance_lines_required", 400);
  const seen = new Set();
  const clean = lines.map((l) => {
    const awbNumber = String(l?.awbNumber || "").trim().slice(0, 120);
    const amountCents = Number.isSafeInteger(l?.amountCents) ? l.amountCents : parseReportAmount(l?.amount);
    if (!awbNumber || amountCents == null || amountCents < 0) throw new CodSettlementError("remittance_line_invalid", 400, { awbNumber });
    if (seen.has(awbNumber)) throw new CodSettlementError("remittance_duplicate_awb", 400, { awbNumber });
    seen.add(awbNumber);
    return { awbNumber, amountCents };
  });
  const sourceDigest = crypto.createHash("sha256").update(JSON.stringify([ref, clean])).digest("hex");

  return db.$transaction(async (tx) => {
    const existing = await tx.codRemittance.findUnique({ where: { provider_reference: { provider: "SAMEDAY", reference: ref } } });
    if (existing) {
      if (existing.sourceDigest !== sourceDigest) throw new CodSettlementError("remittance_reference_conflict");
      return { remittance: existing, alreadyImported: true };
    }
    const remittance = await tx.codRemittance.create({
      data: {
        reference: ref, transferredAt: transferredAt ? new Date(transferredAt) : null, reportedTotalCents: clean.reduce((t, l) => t + l.amountCents, 0),
        lineCount: clean.length, source, sourceDigest, importedById: actorId,
      },
    });
    const summary = { MATCHED: 0, AMOUNT_MISMATCH: 0, DUPLICATE: 0, UNMATCHED: 0 };
    for (const l of clean) {
      const line = await tx.codRemittanceLine.create({ data: { remittanceId: remittance.id, awbNumber: l.awbNumber, amountCents: l.amountCents } });
      const rows = await tx.$queryRaw`SELECT "id" FROM "CodCollection" WHERE "awbNumber" = ${l.awbNumber} FOR UPDATE`;
      const collection = rows.length === 1 ? await tx.codCollection.findUnique({ where: { id: rows[0].id } }) : null;
      let matchStatus;
      if (!collection) matchStatus = "UNMATCHED";
      else if (collection.remittanceLineId || ["SETTLED", "AVAILABLE", "REPORTED"].includes(collection.status)) matchStatus = "DUPLICATE";
      else if (collection.expectedCents !== l.amountCents || collection.status !== "EXPECTED") matchStatus = "AMOUNT_MISMATCH";
      else matchStatus = "MATCHED";
      if (collection && matchStatus !== "DUPLICATE") {
        await tx.codCollection.update({
          where: { id: collection.id },
          data: { remittanceLineId: line.id, reportedCents: l.amountCents, status: matchStatus === "MATCHED" ? "REPORTED" : "MISMATCH" },
        });
      }
      await tx.codRemittanceLine.update({ where: { id: line.id }, data: { matchStatus } });
      summary[matchStatus] += 1;
    }
    return { remittance, summary, alreadyImported: false };
  }, LOCK_TX);
}

/**
 * Artfest confirmă încasarea în bancă a borderoului. Doar suma egală cu totalul borderoului face rambursurile
 * potrivite disponibile; altfel borderoul rămâne MISMATCH (verificare Admin). Idempotent.
 */
export async function confirmRemittanceBankReceipt({ db = defaultPrisma, remittanceId, bankReceivedCents, bankReference, bankReceivedAt, actorId = null, now = new Date(), config = codSettlementConfig() }) {
  if (!config.enabled) throw new CodSettlementError("cod_settlement_disabled");
  if (!Number.isSafeInteger(bankReceivedCents) || bankReceivedCents < 0) throw new CodSettlementError("bank_amount_invalid", 400);
  if (!String(bankReference || "").trim()) throw new CodSettlementError("bank_reference_required", 400);
  return db.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw`SELECT "id" FROM "CodRemittance" WHERE "id" = ${String(remittanceId)} FOR UPDATE`;
    if (!row) throw new CodSettlementError("not_found", 404);
    const remittance = await tx.codRemittance.findUnique({ where: { id: row.id } });
    if (remittance.status === "BANK_CONFIRMED") return { remittance, available: 0, alreadyConfirmed: true };
    const matches = bankReceivedCents === remittance.reportedTotalCents;
    const updated = await tx.codRemittance.update({
      where: { id: remittance.id },
      data: {
        bankReceivedCents, bankReference: String(bankReference).trim().slice(0, 120), bankReceivedAt: bankReceivedAt ? new Date(bankReceivedAt) : now,
        ...(matches ? { status: "BANK_CONFIRMED", bankConfirmedAt: now, bankConfirmedById: actorId } : { status: "MISMATCH" }),
      },
    });
    if (!matches) return { remittance: updated, available: 0, mismatch: true };
    const { count } = await tx.codCollection.updateMany({
      where: { status: "REPORTED", remittanceLine: { is: { remittanceId: remittance.id, matchStatus: "MATCHED" } } },
      data: { status: "AVAILABLE", availableAt: now },
    });
    return { remittance: updated, available: count };
  }, LOCK_TX);
}

/* =========================================================
   3. Decontări (Admin) - fără transfer bancar automat
========================================================= */

const pushHistory = (history, entry) => [...(Array.isArray(history) ? history : []), entry].slice(-50);

/** Decont nou cu toate rambursurile DISPONIBILE ale furnizorului, încă nedecontate. Unic pe ramburs (DB). */
export async function createSettlementDraft({ db = defaultPrisma, vendorId, actorId = null, now = new Date(), config = codSettlementConfig() }) {
  if (!config.enabled) throw new CodSettlementError("cod_settlement_disabled");
  return db.$transaction(async (tx) => {
    const ids = await tx.$queryRaw`
      SELECT c."id" FROM "CodCollection" c
      WHERE c."vendorId" = ${String(vendorId)} AND c."status" = 'AVAILABLE'
        AND NOT EXISTS (SELECT 1 FROM "VendorSettlementItem" i WHERE i."codCollectionId" = c."id")
      ORDER BY c."availableAt" ASC FOR UPDATE OF c`;
    if (!ids.length) return null;
    const collections = await tx.codCollection.findMany({ where: { id: { in: ids.map((r) => r.id) } } });
    const sum = (f) => collections.reduce((t, c) => t + Number(f(c) || 0), 0);
    const settlement = await tx.vendorSettlement.create({
      data: {
        vendorId: String(vendorId), currency: collections[0].currency, ruleVersion: config.ruleVersion, createdById: actorId, itemCount: collections.length,
        collectedCents: sum((c) => c.reportedCents), shippingRetainedCents: sum((c) => c.shippingRetainedCents),
        payableCents: sum((c) => c.vendorPayableCents), commissionInfoCents: sum((c) => c.commissionCents),
        history: pushHistory([], { at: now.toISOString(), by: actorId, action: "CREATED" }),
        items: {
          create: collections.map((c) => ({
            codCollectionId: c.id, collectedCents: c.reportedCents, shippingRetainedCents: c.shippingRetainedCents, payableCents: c.vendorPayableCents,
          })),
        },
      },
      include: { items: true },
    });
    return settlement;
  }, LOCK_TX);
}

async function lockSettlement(tx, id) {
  const [row] = await tx.$queryRaw`SELECT "id" FROM "VendorSettlement" WHERE "id" = ${String(id)} FOR UPDATE`;
  if (!row) throw new CodSettlementError("not_found", 404);
  return tx.vendorSettlement.findUnique({ where: { id: row.id }, include: { items: true } });
}

export async function approveSettlement({ db = defaultPrisma, settlementId, actorId = null, now = new Date(), config = codSettlementConfig() }) {
  if (!config.enabled) throw new CodSettlementError("cod_settlement_disabled");
  return db.$transaction(async (tx) => {
    const s = await lockSettlement(tx, settlementId);
    if (s.status === "APPROVED") return s;
    if (s.status !== "DRAFT") throw new CodSettlementError("settlement_not_draft");
    return tx.vendorSettlement.update({
      where: { id: s.id },
      data: { status: "APPROVED", approvedById: actorId, approvedAt: now, history: pushHistory(s.history, { at: now.toISOString(), by: actorId, action: "APPROVED" }) },
    });
  }, LOCK_TX);
}

/** Plata făcută de Admin în afara aplicației (ordin de plată), doar înregistrată. Rambursurile devin SETTLED. */
export async function markSettlementPaid({ db = defaultPrisma, settlementId, paidReference, paidAt = null, actorId = null, now = new Date(), config = codSettlementConfig() }) {
  if (!config.enabled) throw new CodSettlementError("cod_settlement_disabled");
  if (!String(paidReference || "").trim()) throw new CodSettlementError("paid_reference_required", 400);
  return db.$transaction(async (tx) => {
    const s = await lockSettlement(tx, settlementId);
    if (s.status === "PAID") return s;
    if (s.status !== "APPROVED") throw new CodSettlementError("settlement_not_approved");
    const { count } = await tx.codCollection.updateMany({ where: { id: { in: s.items.map((i) => i.codCollectionId) }, status: "AVAILABLE" }, data: { status: "SETTLED" } });
    if (count !== s.items.length) throw new CodSettlementError("settlement_items_changed");
    return tx.vendorSettlement.update({
      where: { id: s.id },
      data: {
        status: "PAID", paidById: actorId, paidAt: paidAt ? new Date(paidAt) : now, paidReference: String(paidReference).trim().slice(0, 120),
        history: pushHistory(s.history, { at: now.toISOString(), by: actorId, action: "PAID", data: { paidReference } }),
      },
    });
  }, LOCK_TX);
}

/** Anulare doar înainte de plată: rambursurile revin disponibile pentru un decont nou. */
export async function cancelSettlement({ db = defaultPrisma, settlementId, actorId = null, reason = null, now = new Date(), config = codSettlementConfig() }) {
  if (!config.enabled) throw new CodSettlementError("cod_settlement_disabled");
  return db.$transaction(async (tx) => {
    const s = await lockSettlement(tx, settlementId);
    if (s.status === "CANCELLED") return s;
    if (s.status === "PAID") throw new CodSettlementError("settlement_already_paid");
    await tx.vendorSettlementItem.deleteMany({ where: { settlementId: s.id } });
    return tx.vendorSettlement.update({
      where: { id: s.id },
      data: { status: "CANCELLED", cancelledAt: now, history: pushHistory(s.history, { at: now.toISOString(), by: actorId, action: "CANCELLED", data: { reason, items: s.items.map((i) => i.codCollectionId) } }) },
    });
  }, LOCK_TX);
}

/* =========================================================
   4. Situația (Admin: tot; furnizor: doar a lui)
========================================================= */

const STATUS_GROUPS = {
  estimated: ["EXPECTED", "REPORTED", "MISMATCH"],
  collected: ["AVAILABLE", "SETTLED"],
  available: ["AVAILABLE"],
  settled: ["SETTLED"],
};

/** Sume separate: estimate (neconfirmate), încasate (confirmate), disponibile pentru decontare, decontate. */
export function codSummary(collections = []) {
  const sum = (statuses, f) => collections.filter((c) => statuses.includes(c.status)).reduce((t, c) => t + Number(f(c) || 0), 0);
  return {
    estimatedCents: sum(STATUS_GROUPS.estimated, (c) => c.expectedCents),
    collectedCents: sum(STATUS_GROUPS.collected, (c) => c.reportedCents),
    availablePayableCents: sum(STATUS_GROUPS.available, (c) => c.vendorPayableCents),
    settledPayableCents: sum(STATUS_GROUPS.settled, (c) => c.vendorPayableCents),
    mismatchCount: collections.filter((c) => c.status === "MISMATCH").length,
  };
}

export async function listCodOverview({ db = defaultPrisma, vendorId = null, take = 300 }) {
  const where = vendorId ? { vendorId: String(vendorId) } : {};
  const [collections, settlements] = await Promise.all([
    db.codCollection.findMany({ where, orderBy: { createdAt: "desc" }, take: Math.min(Number(take) || 300, 1000), include: { settlementItem: { select: { settlementId: true } } } }),
    db.vendorSettlement.findMany({ where, orderBy: { createdAt: "desc" }, take: 100 }),
  ]);
  return { collections, settlements, summary: codSummary(collections) };
}
