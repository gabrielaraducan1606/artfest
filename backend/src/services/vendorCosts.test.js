// Regulile pure ale evidenței costurilor și ale politicii de transfer (fără bază de date, fără Stripe).
// Fluxurile reale pe PostgreSQL: vendorCosts.pg.test.js (opt-in).
//
// Rulare: npm run test:backend:file -- src/services/vendorCosts.test.js

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5/x";

import test from "node:test";
import assert from "node:assert/strict";
import {
  bearerAndStatus, costRecoveryConfig, costSummary, costTrackingEnabled, feeAllocationByVendor, refundFeeCost, suggestedResponsibleParty,
} from "./vendorCosts.js";
import { decideTransferRelease, releaseEventKey, releaseKind, transferReleaseConfig } from "./transferReleasePolicy.js";

test("taxa nerecuperabilă: integrală = taxa alocată; parțială = proporțională; cumulat plafonat", () => {
  assert.equal(refundFeeCost({ feeCents: 234, grossCents: 8900, scope: "FULL", refundedCents: 8900 }), 234);
  assert.equal(refundFeeCost({ feeCents: 300, grossCents: 10000, scope: "PARTIAL", refundedCents: 2500 }), 75);
  assert.equal(refundFeeCost({ feeCents: 300, grossCents: 10000, scope: "PARTIAL", refundedCents: 9000, alreadyRecordedCents: 250 }), 50);
  assert.equal(refundFeeCost({ feeCents: 300, grossCents: 10000, scope: "FULL", refundedCents: 10000, alreadyRecordedCents: 300 }), 0);
  assert.equal(refundFeeCost({ feeCents: 300, grossCents: 10000, scope: "PARTIAL", refundedCents: 50000 }), 300); // peste brut -> plafon
  assert.equal(refundFeeCost({ feeCents: 0, grossCents: 10000, scope: "FULL", refundedCents: 10000 }), 0);
});

test("alocarea taxei din ledger: doar rândurile cu meta completă (comenzile vechi nu generează costuri)", () => {
  const map = feeAllocationByVendor([
    { vendorId: "a", meta: { gross: 89, stripeFeeAllocated: 2.34 } },
    { vendorId: "a", meta: { gross: 11, stripeFeeAllocated: 0.29 } },
    { vendorId: "b", meta: { gross: 50 } },
    { vendorId: "c", meta: null },
  ]);
  assert.deepEqual([...map.entries()], [["a", { feeCents: 263, grossCents: 10000 }]]);
});

test("regula ciornă: nimic datorat; Artfest / procesator -> suportat de Artfest; nedeterminat -> fără deducere", () => {
  assert.deepEqual(bearerAndStatus({ responsibleParty: "CUSTOMER" }), { costBearer: "VENDOR", status: "RECORDED" });
  assert.deepEqual(bearerAndStatus({ responsibleParty: "VENDOR" }), { costBearer: "VENDOR", status: "RECORDED" });
  assert.deepEqual(bearerAndStatus({ responsibleParty: "ARTFEST" }), { costBearer: "ARTFEST", status: "ARTFEST_BORNE" });
  assert.deepEqual(bearerAndStatus({ responsibleParty: "PAYMENT_PROVIDER" }), { costBearer: "ARTFEST", status: "ARTFEST_BORNE" });
  assert.deepEqual(bearerAndStatus({ responsibleParty: "UNDETERMINED" }), { costBearer: null, status: "RECORDED" });
  assert.equal(bearerAndStatus({ responsibleParty: "CUSTOMER", ruleVersion: "necunoscută" }).status, "RECORDED");
  assert.equal(suggestedResponsibleParty({ source: "ADMIN" }), "UNDETERMINED");
  assert.equal(suggestedResponsibleParty({ source: "STRIPE_DASHBOARD" }), "UNDETERMINED");
  assert.equal(suggestedResponsibleParty({ kind: "TRANSFER_NOT_RECOVERED" }), "VENDOR");
});

test("comutatoare: evidența și recuperarea oprite implicit; recuperarea cere și regula aprobată", () => {
  assert.equal(costTrackingEnabled({}), false);
  assert.equal(costRecoveryConfig({}).enabled, false);
  assert.equal(costRecoveryConfig({ VENDOR_COST_TRACKING_ENABLED: "true", VENDOR_COST_RECOVERY_ENABLED: "true" }).enabled, false);
  assert.equal(costRecoveryConfig({ VENDOR_COST_TRACKING_ENABLED: "true", VENDOR_COST_RECOVERY_ENABLED: "true" }).ruleApproved, false);
});

test("sumarul: datoria include doar costurile recuperabile, nu cele înregistrate / contestate / anulate", () => {
  const s = costSummary([
    { amountCents: 300, recoveredCents: 0, status: "RECORDED", responsibleParty: "UNDETERMINED" },
    { amountCents: 500, recoveredCents: 200, status: "PARTIALLY_RECOVERED", responsibleParty: "CUSTOMER" },
    { amountCents: 100, recoveredCents: 0, status: "DISPUTED", responsibleParty: "VENDOR" },
    { amountCents: 100, recoveredCents: 0, status: "WAIVED", responsibleParty: "VENDOR" },
  ]);
  assert.deepEqual(s, { recordedCents: 1000, recoveredCents: 200, owedCents: 300, undeterminedCount: 1, disputedCount: 1 });
});

/* ---------------- politica momentului transferului (neconectată) ---------------- */

const DAY = 86400000;
const t0 = new Date("2027-03-10T10:00:00Z");
const ON = { enabled: true, startAt: new Date("2027-03-01T00:00:00Z"), ruleVersion: "test" };
const paid = (extra = {}) => ({ paymentMethod: "CARD", status: "PAID", paidAt: t0, ...extra });
const at = (days) => new Date(t0.getTime() + days * DAY);

test("politica e oprită implicit; comenzile istorice rămân pe fluxul existent", () => {
  assert.equal(transferReleaseConfig({}).enabled, false);
  assert.equal(transferReleaseConfig({ TRANSFER_RELEASE_POLICY_ENABLED: "true" }).enabled, false); // fără START
  assert.equal(decideTransferRelease({ order: paid(), shipment: {}, now: at(1) }).state, "LEGACY");
  assert.equal(decideTransferRelease({ order: paid({ paidAt: new Date("2027-02-01") }), shipment: {}, config: ON, now: at(1) }).state, "LEGACY");
  assert.equal(decideTransferRelease({ order: { paymentMethod: "COD", paidAt: t0 }, shipment: {}, config: ON }).state, "NOT_TRANSFERABLE");
});

test("Sameday: AWB generat nu eliberează; doar DELIVERED confirmat pe AWB-ul curent", () => {
  const shipment = { fulfillment: "ARTFEST_SAMEDAY", status: "SHIPPED", currentAwbId: "awb2" };
  const intransit = [{ mappedStatus: "IN_TRANSIT", occurredAt: at(1), courierAwbId: "awb2" }];
  assert.equal(decideTransferRelease({ order: paid(), shipment, trackingEvents: intransit, config: ON, now: at(2) }).state, "WAIT");
  const oldAwb = [{ mappedStatus: "DELIVERED", occurredAt: at(2), courierAwbId: "awb1" }];
  assert.equal(decideTransferRelease({ order: paid(), shipment, trackingEvents: oldAwb, config: ON, now: at(3) }).state, "WAIT");
  const returned = [{ mappedStatus: "DELIVERED", occurredAt: at(2), courierAwbId: "awb2", inReturn: true }];
  assert.equal(decideTransferRelease({ order: paid(), shipment, trackingEvents: returned, config: ON, now: at(3) }).state, "WAIT");
  const ok = decideTransferRelease({ order: paid(), shipment, trackingEvents: [{ mappedStatus: "DELIVERED", occurredAt: at(2), courierAwbId: "awb2" }], config: ON, now: at(2.1) });
  assert.deepEqual([ok.state, ok.reason, ok.kind], ["RELEASE", "trigger_confirmed", "ARTFEST_SAMEDAY"]);
});

test("fără blocare nedeterminată: Admin după 10 zile fără livrare, eliberare la termen fără incident", () => {
  const shipment = { fulfillment: "ARTFEST_SAMEDAY", status: "SHIPPED" };
  assert.equal(decideTransferRelease({ order: paid(), shipment, config: ON, now: at(11) }).state, "ADMIN_REVIEW");
  const late = decideTransferRelease({ order: paid(), shipment, config: ON, now: at(31) });
  assert.deepEqual([late.state, late.reason], ["RELEASE", "settlement_deadline_reached"]);
  // incident deschis: Admin, nu eliberare automată
  assert.equal(decideTransferRelease({ order: paid(), shipment, incidents: { complaint: true }, config: ON, now: at(31) }).state, "ADMIN_REVIEW");
  // blocare Admin cu termen, apoi revine la regula normală
  assert.equal(decideTransferRelease({ order: paid(), shipment, adminHold: { active: true, until: at(40) }, config: ON, now: at(31) }).state, "HOLD");
  assert.equal(decideTransferRelease({ order: paid(), shipment, adminHold: { active: true, until: at(30) }, config: ON, now: at(31) }).state, "RELEASE");
  // rambursare / dispută / anulare: nu se transferă
  assert.equal(decideTransferRelease({ order: paid(), shipment, incidents: { refund: true }, config: ON, now: at(31) }).state, "NOT_TRANSFERABLE");
  assert.equal(decideTransferRelease({ order: paid(), shipment: { ...shipment, status: "RETURNED" }, config: ON, now: at(31) }).state, "NOT_TRANSFERABLE");
});

test("curier propriu, ridicare personală, personalizat, eveniment: dovezi și termene distincte", () => {
  const own = { fulfillment: "VENDOR_COURIER" };
  assert.equal(decideTransferRelease({ order: paid(), shipment: own, evidence: { deliveredAt: at(2) }, config: ON, now: at(6) }).state, "WAIT"); // fără AWB
  const ownOk = { trackingNumber: "123", courierName: "Fan", deliveredAt: at(2) };
  assert.equal(decideTransferRelease({ order: paid(), shipment: own, evidence: ownOk, config: ON, now: at(4) }).state, "WAIT"); // așteptare 3 zile
  assert.equal(decideTransferRelease({ order: paid(), shipment: own, evidence: ownOk, config: ON, now: at(5.1) }).state, "RELEASE");

  const pickup = { pickup: true };
  assert.equal(releaseKind(pickup), "PICKUP");
  assert.equal(decideTransferRelease({ order: paid(), shipment: pickup, evidence: { pickupConfirmedAt: at(1) }, config: ON, now: at(2.1) }).state, "RELEASE");

  const custom = { hasPersonalization: true, fulfillment: "ARTFEST_SAMEDAY" };
  const delivered = [{ mappedStatus: "DELIVERED", occurredAt: at(5) }];
  assert.equal(decideTransferRelease({ order: paid(), shipment: custom, trackingEvents: delivered, config: ON, now: at(6) }).state, "WAIT"); // fără aprobarea personalizării
  assert.equal(decideTransferRelease({ order: paid(), shipment: custom, trackingEvents: delivered, evidence: { personalizationApprovedAt: at(0.5) }, config: ON, now: at(6) }).state, "RELEASE");
  assert.equal(decideTransferRelease({ order: paid(), shipment: custom, config: ON, now: at(20) }).state, "WAIT"); // termen mai lung
  assert.equal(decideTransferRelease({ order: paid(), shipment: custom, config: ON, now: at(46) }).state, "RELEASE");

  const event = { isEventService: true, eventDate: at(20) };
  assert.equal(decideTransferRelease({ order: paid(), shipment: event, config: ON, now: at(21) }).state, "WAIT");
  assert.equal(decideTransferRelease({ order: paid(), shipment: event, config: ON, now: at(22.1) }).state, "RELEASE");
});

test("procesarea unui eveniment are cheie stabilă (fără dublare)", () => {
  assert.equal(releaseEventKey("s1", { dedupeKey: "abc" }), releaseEventKey("s1", { dedupeKey: "abc", id: "altul" }));
  assert.notEqual(releaseEventKey("s1", { dedupeKey: "abc" }), releaseEventKey("s2", { dedupeKey: "abc" }));
});
