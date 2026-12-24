// Intrarea politicii de transfer din evenimentele confirmate de curier (neconectată) + costul AWB raportat
// (doar evidență). Bază simulată, fără rețea.
//
// Rulare: npm run test:backend:file -- src/couriers/tracking/transferReleaseInput.test.js

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5/x";

import test from "node:test";
import assert from "node:assert/strict";
import { loadTransferReleaseInput, previewTransferRelease } from "./transferReleaseInput.js";
import { recordAwbReportedCost } from "../../services/shipping/shippingBilling.js";

const t0 = new Date("2027-03-10T10:00:00Z");
const ON = { enabled: true, startAt: new Date("2027-03-01T00:00:00Z"), ruleVersion: "test" };

function fakeDb({ events = [], awbs = [{ id: "awb2", shipmentId: "s1", status: "CREATED", createdAt: t0 }], refunds = 0, direction = "OUTBOUND" } = {}) {
  return {
    shipment: {
      findUnique: async () => ({
        id: "s1", orderId: "o1", vendorId: "v1", status: "SHIPPED", direction, method: "COURIER", fulfillment: "ARTFEST_SAMEDAY", awb: "AWB2",
        order: { id: "o1", paymentMethod: "CARD", status: "PAID", paidAt: t0 },
      }),
    },
    courierAwb: { findFirst: async ({ where }) => awbs.find((a) => a.shipmentId === where.shipmentId && a.status === where.status) || null },
    shipmentTrackingEvent: {
      findMany: async ({ where }) => events.filter((e) => e.courierAwbId === where.courierAwbId && e.mappedStatus != null),
    },
    orderRefund: { count: async () => refunds },
  };
}

const at = (days) => new Date(t0.getTime() + days * 86400000);

test("doar evenimentele mapate ale AWB-ului curent intră în decizie; AWB-ul singur nu eliberează", async () => {
  const events = [
    { id: "e1", dedupeKey: "k1", mappedStatus: "DELIVERED", courierAwbId: "awb1", occurredAt: at(1) }, // AWB anulat
    { id: "e2", dedupeKey: "k2", mappedStatus: "IN_TRANSIT", courierAwbId: "awb2", occurredAt: at(1) },
    { id: "e3", dedupeKey: "k3", mappedStatus: null, courierAwbId: "awb2", occurredAt: at(2) }, // status nemapat
  ];
  const input = await loadTransferReleaseInput({ db: fakeDb({ events }), shipmentId: "s1" });
  assert.deepEqual(input.trackingEvents.map((e) => e.id), ["e2"]);
  assert.equal(input.shipment.currentAwbId, "awb2");
  const d = await previewTransferRelease({ db: fakeDb({ events }), shipmentId: "s1", config: ON, now: at(3) });
  assert.equal(d.state, "WAIT");
});

test("DELIVERED confirmat pe AWB-ul curent -> RELEASE (doar previzualizare), cheie stabilă de procesare", async () => {
  const events = [{ id: "e4", dedupeKey: "kd", mappedStatus: "DELIVERED", courierAwbId: "awb2", occurredAt: at(2), inReturn: false }];
  const d = await previewTransferRelease({ db: fakeDb({ events }), shipmentId: "s1", config: ON, now: at(2.5) });
  assert.deepEqual([d.state, d.processingKey], ["RELEASE", "release:s1:kd"]);
  // politica oprită (implicit): fluxul istoric, nimic schimbat
  assert.equal((await previewTransferRelease({ db: fakeDb({ events }), shipmentId: "s1", now: at(2.5) })).state, "LEGACY");
  // rambursare existentă: nu se transferă
  assert.equal((await previewTransferRelease({ db: fakeDb({ events, refunds: 1 }), shipmentId: "s1", config: ON, now: at(2.5) })).state, "NOT_TRANSFERABLE");
  // fără AWB curent (anulat): niciun eveniment nu contează
  assert.equal((await previewTransferRelease({ db: fakeDb({ events, awbs: [] }), shipmentId: "s1", config: ON, now: at(2.5) })).state, "WAIT");
  // retur: nu se evaluează
  assert.equal(await previewTransferRelease({ db: fakeDb({ direction: "RETURN" }), shipmentId: "s1", config: ON }), null);
});

test("costul raportat la AWB: doar coloana informativă, doar OUTBOUND, valori invalide ignorate", async () => {
  const calls = [];
  const db = { shipmentDelivery: { updateMany: async (q) => (calls.push(q), { count: 1 }) } };
  assert.deepEqual(await recordAwbReportedCost({ db, shipmentId: "s1", awbCost: 17.5 }), { recorded: true });
  assert.deepEqual(calls[0], { where: { shipmentId: "s1", shipment: { is: { direction: "OUTBOUND" } } }, data: { carrierCostAwbReported: "17.50" } });
  assert.deepEqual(Object.keys(calls[0].data), ["carrierCostAwbReported"]); // nimic altceva (carrierCost, vendorShippingCost) atins
  assert.equal((await recordAwbReportedCost({ db, shipmentId: "s1", awbCost: null })).reason, "cost_missing");
  assert.equal((await recordAwbReportedCost({ db, shipmentId: "s1", awbCost: "abc" })).reason, "cost_invalid");
  assert.equal((await recordAwbReportedCost({ db, shipmentId: "s1", awbCost: -3 })).reason, "cost_invalid");
  assert.equal(calls.length, 1);
  const none = { shipmentDelivery: { updateMany: async () => ({ count: 0 }) } };
  assert.equal((await recordAwbReportedCost({ db: none, shipmentId: "s1", awbCost: "12.30" })).reason, "delivery_not_found");
});
