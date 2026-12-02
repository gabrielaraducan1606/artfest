// node --test src/pages/Admin/AdminDesktop/tabs/adminFairReception.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { replaceRow, rowReceiveAction } from "./adminFairReception.js";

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
