// src/routes/vendorCostsRoutes.js
//
// Costuri nerecuperabile (services/vendorCosts.js): Admin vede tot și decide responsabilul / renunțarea;
// vânzătorul vede doar costurile lui și le poate contesta. Fără evidență activă (migrație neaplicată)
// răspunsul e gol, nu o eroare.

import { Router } from "express";
import { prisma } from "../db.js";
import { authRequired, requireRole } from "../api/auth.js";
import { requireVendor } from "./artfestFairHttp.js";
import { changeCostStatus, costRecoveryConfig, costTrackingEnabled, listVendorCosts, setCostResponsibility, VendorCostError } from "../services/vendorCosts.js";

const cents = (v) => Math.round(Number(v || 0)) / 100;

export function costView(c, { admin = false } = {}) {
  return {
    id: c.id,
    orderId: c.orderId,
    orderNumber: c.order?.orderNumber || null,
    ...(admin ? { vendorId: c.vendorId, vendorName: c.vendor?.displayName || null, basis: c.basis || null } : {}),
    orderRefundId: c.orderRefundId,
    salesChannel: c.salesChannel,
    kind: c.kind,
    refundScope: c.refundScope,
    reasonCode: c.reasonCode,
    reasonNote: c.reasonNote,
    responsibleParty: c.responsibleParty,
    costBearer: c.costBearer,
    amount: cents(c.amountCents),
    recovered: cents(c.recoveredCents),
    remaining: cents(c.amountCents - c.recoveredCents),
    currency: c.currency,
    ruleVersion: c.ruleVersion,
    status: c.status,
    createdAt: c.createdAt,
    history: (c.events || []).map((e) => ({ type: e.type, at: e.createdAt, data: e.data || null })),
  };
}

const summaryView = (s) => ({
  recorded: cents(s.recordedCents),
  recovered: cents(s.recoveredCents),
  owed: cents(s.owedCents),
  undeterminedCount: s.undeterminedCount,
  disputedCount: s.disputedCount,
});

async function list(req, res, { admin }) {
  if (!costTrackingEnabled()) return res.json({ enabled: false, costs: [], summary: summaryView({}), recovery: costRecoveryConfig() });
  const { charges, summary, recovery } = await listVendorCosts({
    prisma,
    vendorId: admin ? req.query.vendorId || null : req.vendorId,
    status: req.query.status || null,
  });
  res.json({ enabled: true, costs: charges.map((c) => costView(c, { admin })), summary: summaryView(summary), recovery });
}

const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error instanceof VendorCostError) return res.status(error.status).json({ error: error.code });
    next(error);
  }
};
const requireTracking = (req, res, next) => (costTrackingEnabled() ? next() : res.status(409).json({ error: "cost_tracking_disabled" }));

export const adminVendorCostsRouter = Router();
adminVendorCostsRouter.use(authRequired, requireRole("ADMIN"));
adminVendorCostsRouter.get("/", handle((req, res) => list(req, res, { admin: true })));
adminVendorCostsRouter.post(
  "/:id/responsibility",
  requireTracking,
  handle(async (req, res) => {
    const { responsibleParty, reasonCode, reasonNote } = req.body || {};
    const updated = await setCostResponsibility({ prisma, chargeId: req.params.id, responsibleParty, reasonCode, reasonNote, actorUserId: req.user?.sub || null });
    res.json({ ok: true, status: updated.status, costBearer: updated.costBearer });
  })
);
for (const action of ["waive", "resolve"]) {
  adminVendorCostsRouter.post(
    `/:id/${action}`,
    requireTracking,
    handle(async (req, res) => {
      const updated = await changeCostStatus({ prisma, chargeId: req.params.id, action, note: req.body?.note, actorUserId: req.user?.sub || null });
      res.json({ ok: true, status: updated.status });
    })
  );
}

export const vendorCostsRouter = Router();
vendorCostsRouter.use(authRequired, requireVendor);
vendorCostsRouter.get("/", handle((req, res) => list(req, res, { admin: false })));
vendorCostsRouter.post(
  "/:id/dispute",
  requireTracking,
  handle(async (req, res) => {
    const updated = await changeCostStatus({ prisma, chargeId: req.params.id, action: "dispute", note: req.body?.note, actorUserId: req.user?.sub || null, vendorId: req.vendorId });
    res.json({ ok: true, status: updated.status });
  })
);
