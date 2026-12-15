import { test } from "node:test";
import assert from "node:assert/strict";
import { reservationAdminLink, reservedInfoOf } from "./posReservedOnline.js";
import { scanRejectMessage, searchItemAction } from "./adminFairPos.js";

const res = (id, quantity, status = "CONFIRMED") => ({ id, reference: `CAD-${id}`, quantity, status, holdUntil: null });

test("reservedInfoOf: din scanare (cantități + stoc liber) și din problema de preview", () => {
  assert.equal(reservedInfoOf({ inventoryItemId: "a", reservedQty: 0, reservations: [] }), null);
  assert.equal(reservedInfoOf(null), null);
  const scan = reservedInfoOf({ inventoryItemId: "a", title: "Cană", reservedQty: 2, freeQty: 1, reservations: [res("1", 2)] });
  assert.deepEqual(scan, { inventoryItemId: "a", title: "Cană", reservedQty: 2, freeQty: 1, reservations: [res("1", 2)] });
  // problema de preview nu are reservedQty: suma rezervărilor
  const fromPreview = reservedInfoOf({ inventoryItemId: "b", title: "X", reservations: [res("1", 1), res("2", 2, "PENDING")] });
  assert.equal(fromPreview.reservedQty, 3);
  assert.equal(fromPreview.freeQty, null);
});

test("reservationAdminLink: deschide rezervarea în Admin", () => {
  assert.equal(reservationAdminLink("r 1"), "/admin?tab=artfestFair&section=reservations&reservation=r%201");
});

test("scanare repetată: limita e stocul LIBER când există rezervări online", () => {
  const item = { inventoryItemId: "a", title: "Cană", sellable: true, availableQty: 3, reservedQty: 2, freeQty: 1 };
  assert.equal(scanRejectMessage([], item), "");
  assert.match(scanRejectMessage([{ inventoryItemId: "a", quantity: 1 }], item), /doar 1 buc\. libere .*2 rezervate online/);
  // fără rezervări: comportamentul vechi
  const plain = { inventoryItemId: "p", title: "P", sellable: true, availableQty: 2 };
  assert.equal(scanRejectMessage([{ inventoryItemId: "p", quantity: 1 }], plain), "");
  assert.match(scanRejectMessage([{ inventoryItemId: "p", quantity: 2 }], plain), /stoc insuficient/);
});

test("căutare: produsul vandabil parțial rezervat arată câte bucăți sunt rezervate", () => {
  const a = searchItemAction({ sellable: true, requiresPrice: false, reservedQty: 2, freeQty: 1 });
  assert.equal(a.kind, "add");
  assert.match(a.text, /Rezervat online: 2 buc\. · libere: 1/);
});
