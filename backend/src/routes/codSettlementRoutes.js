// src/routes/codSettlementRoutes.js
//
// Rambursuri Sameday + decontări (services/codSettlement.js). Admin: centralizare, import borderou, confirmare
// bancară, decont (ciornă / aprobare / plată înregistrată manual / anulare). Furnizor: doar ale lui, doar citire.
// OPRIT implicit (COD_SETTLEMENT_ENABLED): citirile răspund gol, operațiile 409.

import { Router } from "express";
import { prisma } from "../db.js";
import { authRequired, requireRole } from "../api/auth.js";
import { requireVendor } from "./artfestFairHttp.js";
import {
  approveSettlement, cancelSettlement, codSettlementConfig, CodSettlementError, confirmRemittanceBankReceipt, createSettlementDraft,
  importCodRemittance, listCodOverview, markSettlementPaid, parseCodCsv, syncCodCollections, syncCourierAdvancedCosts,
} from "../services/codSettlement.js";

const lei = (c) => (c == null ? null : Math.round(Number(c)) / 100);

export function collectionView(c, { admin = false } = {}) {
  return {
    id: c.id,
    orderId: c.orderId,
    shipmentId: c.shipmentId,
    awbNumber: c.awbNumber,
    salesChannel: c.salesChannel,
    status: c.status,
    currency: c.currency,
    expected: lei(c.expectedCents),
    products: lei(c.productsCents),
    customerShipping: lei(c.customerShippingCents),
    depositPaid: lei(c.depositPaidCents),
    commission: lei(c.commissionCents),
    carrierCost: lei(c.carrierCostCents),
    carrierCostSource: c.carrierCostSource,
    shippingRetained: lei(c.shippingRetainedCents),
    vendorPayable: lei(c.vendorPayableCents),
    reported: lei(c.reportedCents),
    availableAt: c.availableAt,
    settlementId: c.settlementItem?.settlementId || null,
    ...(admin ? { vendorId: c.vendorId, clientReference: c.clientReference, note: c.note, ruleVersion: c.ruleVersion } : {}),
    createdAt: c.createdAt,
  };
}

const settlementView = (s) => ({
  id: s.id,
  vendorId: s.vendorId,
  status: s.status,
  currency: s.currency,
  collected: lei(s.collectedCents),
  shippingRetained: lei(s.shippingRetainedCents),
  payable: lei(s.payableCents),
  commissionInfo: lei(s.commissionInfoCents),
  itemCount: s.itemCount,
  approvedAt: s.approvedAt,
  paidAt: s.paidAt,
  paidReference: s.paidReference,
  cancelledAt: s.cancelledAt,
  history: s.history || [],
  createdAt: s.createdAt,
});

const summaryView = (s = {}) => ({
  estimated: lei(s.estimatedCents || 0),
  collected: lei(s.collectedCents || 0),
  available: lei(s.availablePayableCents || 0),
  settled: lei(s.settledPayableCents || 0),
  mismatchCount: s.mismatchCount || 0,
});

async function overview(req, res, { admin }) {
  const config = codSettlementConfig();
  if (!config.enabled) return res.json({ enabled: false, collections: [], settlements: [], summary: summaryView() });
  const data = await listCodOverview({ db: prisma, vendorId: admin ? req.query.vendorId || null : req.vendorId });
  res.json({
    enabled: true,
    collections: data.collections.map((c) => collectionView(c, { admin })),
    settlements: data.settlements.map(settlementView),
    summary: summaryView(data.summary),
  });
}

const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error instanceof CodSettlementError) return res.status(error.status).json({ error: error.code, ...(error.details ? { details: error.details } : {}) });
    next(error);
  }
};
const actor = (req) => req.user?.sub || null;

export const adminCodSettlementRouter = Router();
adminCodSettlementRouter.use(authRequired, requireRole("ADMIN"));
adminCodSettlementRouter.get("/", handle((req, res) => overview(req, res, { admin: true })));
adminCodSettlementRouter.post(
  "/sync",
  handle(async (_req, res) => {
    const cod = await syncCodCollections({ db: prisma });
    const courier = await syncCourierAdvancedCosts({ db: prisma });
    res.json({ ok: true, cod, courier });
  })
);
adminCodSettlementRouter.post(
  "/remittances",
  handle(async (req, res) => {
    const { reference, transferredAt, lines, csv, mapping } = req.body || {};
    const parsed = csv ? parseCodCsv(csv, mapping) : lines;
    const result = await importCodRemittance({ db: prisma, reference, transferredAt, lines: parsed, source: csv ? "CSV_MAPPED" : "MANUAL_JSON", actorId: actor(req) });
    res.status(result.alreadyImported ? 200 : 201).json({ ok: true, remittanceId: result.remittance.id, alreadyImported: result.alreadyImported, summary: result.summary || null });
  })
);
adminCodSettlementRouter.post(
  "/remittances/:id/bank-receipt",
  handle(async (req, res) => {
    const { bankReceived, bankReference, bankReceivedAt } = req.body || {};
    const result = await confirmRemittanceBankReceipt({
      db: prisma, remittanceId: req.params.id, bankReceivedCents: Math.round(Number(bankReceived) * 100), bankReference, bankReceivedAt, actorId: actor(req),
    });
    res.json({ ok: true, status: result.remittance.status, available: result.available, mismatch: Boolean(result.mismatch) });
  })
);
adminCodSettlementRouter.post(
  "/settlements",
  handle(async (req, res) => {
    const s = await createSettlementDraft({ db: prisma, vendorId: req.body?.vendorId, actorId: actor(req) });
    if (!s) return res.status(409).json({ error: "nothing_available" });
    res.status(201).json({ ok: true, settlement: settlementView(s) });
  })
);
const ACTIONS = {
  approve: (req) => approveSettlement({ db: prisma, settlementId: req.params.id, actorId: actor(req) }),
  paid: (req) => markSettlementPaid({ db: prisma, settlementId: req.params.id, paidReference: req.body?.paidReference, paidAt: req.body?.paidAt, actorId: actor(req) }),
  cancel: (req) => cancelSettlement({ db: prisma, settlementId: req.params.id, reason: req.body?.reason, actorId: actor(req) }),
};
for (const [name, run] of Object.entries(ACTIONS)) {
  adminCodSettlementRouter.post(
    `/settlements/:id/${name}`,
    handle(async (req, res) => res.json({ ok: true, settlement: settlementView(await run(req)) }))
  );
}

export const vendorCodSettlementRouter = Router();
vendorCodSettlementRouter.use(authRequired, requireVendor);
vendorCodSettlementRouter.get("/", handle((req, res) => overview(req, res, { admin: false })));
