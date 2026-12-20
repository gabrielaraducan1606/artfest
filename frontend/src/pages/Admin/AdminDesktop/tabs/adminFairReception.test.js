// node --test src/pages/Admin/AdminDesktop/tabs/adminFairReception.test.js
import test from "node:test";
import assert from "node:assert/strict";
import {
  correctionPayload,
  correctionPreview,
  correctionSummary,
  onlineRestockQty,
  receptionStatusLabel,
  replaceRow,
  rowReceiveAction,
  uncoveredReservations,
} from "./adminFairReception.js";

const submitted = {
  id: "a",
  status: "SUBMITTED",
  declaredQty: 5,
  receivedQty: 0,
  belongsToActiveFair: true,
  actions: { canReceive: true },
};

test("Recepție: butonul apare doar când serverul permite recepția (aceleași reguli ca fișa)", () => {
  assert.deepEqual(rowReceiveAction(submitted), { kind: "receive", text: "" });
  // returOnly (participare anulată) - serverul îl permite, formularul spune „doar pentru retur”
  assert.equal(rowReceiveAction({ ...submitted, returnOnly: true }).kind, "receive");
  assert.equal(rowReceiveAction({ ...submitted, actions: { canReceive: false } }).kind, "none");
  assert.equal(rowReceiveAction({ ...submitted, actions: undefined }).kind, "none");
  assert.equal(rowReceiveAction({ ...submitted, belongsToActiveFair: false }).kind, "none");
  assert.equal(rowReceiveAction(null).kind, "none");
});

test("Recepție: rândurile recepționate / refuzate arată starea, fără buton", () => {
  assert.deepEqual(rowReceiveAction({ ...submitted, status: "RECEIVED", receivedQty: 3, actions: { canReceive: false } }), {
    kind: "received",
    text: "Recepționat",
  });
  // chiar dacă un răspuns ar avea canReceive greșit, un rând recepționat nu primește buton
  assert.equal(rowReceiveAction({ ...submitted, status: "RECEIVED" }).kind, "received");
  assert.equal(rowReceiveAction({ ...submitted, status: "REJECTED" }).text, "Refuzat la recepție");
});

test("Recepție: rândul recepționat rămâne pe loc, actualizat; numărătorile vin de la server", () => {
  const list = { filter: "to_receive", counts: { to_receive: 2, received: 0 }, items: [submitted, { ...submitted, id: "b" }] };
  const received = { ...submitted, status: "RECEIVED", receivedQty: 4, actions: { canReceive: false } };
  const next = replaceRow(list, received, { to_receive: 1, received: 1 });
  assert.deepEqual(next.items.map((r) => r.id), ["a", "b"]);
  assert.equal(next.items[0].receivedQty, 4);
  assert.equal(rowReceiveAction(next.items[0]).kind, "received");
  assert.equal(next.items[1], list.items[1]);
  assert.deepEqual(next.counts, { to_receive: 1, received: 1 });
  assert.equal(next.filter, "to_receive");
  // fără numărători noi le păstrează pe cele vechi; fără linie nu schimbă nimic
  assert.deepEqual(replaceRow(list, received).counts, list.counts);
  assert.equal(replaceRow(list, null), list);
});

/* ===================== Corectează recepția ===================== */

const correctionData = {
  correctableQty: 4,
  reasons: [{ value: "NOT_SENT" }, { value: "DAMAGED" }],
  item: { receivedQty: 6, damagedQty: 1, availableQty: 4 },
};

test("Corecție: previzualizarea separă netrimisele (scad recepția) de deteriorate (rămân recepționate)", () => {
  assert.deepEqual(correctionPreview({ quantity: "3", reason: "NOT_SENT" }, correctionData), { receivedQty: 3, damagedQty: 1, availableQty: 1 });
  assert.deepEqual(correctionPreview({ quantity: "4", reason: "DAMAGED" }, correctionData), { receivedQty: 6, damagedQty: 5, availableQty: 0 });
  assert.equal(correctionPreview({ quantity: "5", reason: "DAMAGED" }, correctionData), null);
  assert.equal(correctionPreview({ quantity: "1", reason: "" }, correctionData), null);
});

test("Corecție: cantitatea și motivul sunt obligatorii; cererea conține cantitățile văzute", () => {
  for (const quantity of ["", "0", "-1", "1.5", "5", "1e0"]) {
    assert.ok(correctionPayload({ quantity, reason: "NOT_SENT" }, correctionData).fields.quantity, quantity);
  }
  assert.ok(correctionPayload({ quantity: "1", reason: "" }, correctionData).fields.reason);
  assert.deepEqual(correctionPayload({ quantity: "2", reason: "DAMAGED", note: " ciobit " }, correctionData), {
    body: { quantity: 2, reason: "DAMAGED", note: "ciobit", expectedReceivedQty: 6, expectedDamagedQty: 1 },
  });
});

test("Corecție: stocul online se readaugă doar pentru netrimise, doar cât s-a scăzut la trimitere", () => {
  const data = { ...correctionData, onlineRestock: { available: true, openQty: 7 } };
  const restock = { quantity: "2", reason: "NOT_SENT", restockOnline: true };
  assert.equal(onlineRestockQty(restock, data), 2);
  assert.equal(correctionPayload(restock, data).body.restockOnline, true);
  // debifat implicit
  assert.equal("restockOnline" in correctionPayload({ ...restock, restockOnline: undefined }, data).body, false);
  assert.equal("restockOnline" in correctionPayload({ ...restock, reason: "DAMAGED" }, data).body, false);
  assert.equal(onlineRestockQty(restock, { ...data, onlineRestock: { available: true, openQty: 5 } }), 1); // o bucată trimisă în plus
  assert.equal(onlineRestockQty(restock, { ...data, onlineRestock: { available: false, openQty: 0 } }), 0);
});

test("Corecție: rezervările rămase fără stoc cer confirmare explicită", () => {
  const data = { ...correctionData, reservedOnlineQty: 3 };
  assert.equal(uncoveredReservations({ quantity: "1", reason: "DAMAGED" }, data), 0);
  assert.equal(uncoveredReservations({ quantity: "3", reason: "DAMAGED" }, data), 2);
  assert.ok(correctionPayload({ quantity: "3", reason: "DAMAGED" }, data).fields.reservations);
  assert.equal(correctionPayload({ quantity: "3", reason: "DAMAGED", confirmReservations: true }, data).body.confirmedReservedQty, 3);
});

test("Corecție: linia integral netrimisă nu mai apare „Recepționat”", () => {
  const labels = { RECEIVED: "Recepționat" };
  assert.equal(receptionStatusLabel({ status: "RECEIVED", fullyNotSent: true }, labels), "Netrimis de vânzător");
  assert.equal(receptionStatusLabel({ status: "RECEIVED" }, labels), "Recepționat");
  assert.equal(correctionSummary({ notSentQty: 2, damagedQty: 1 }), "2 netrimise · 1 deteriorate");
  assert.equal(correctionSummary({}), "");
});
