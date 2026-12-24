// Rulare: node --test src/pages/Admin/AdminDesktop/tabs/reservationUpdatePreview.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { blockedText, updateBody, updateLineNote } from "./reservationUpdatePreview.js";

test("nota liniei: reducerea promisă păstrată, produs nou la prețul curent, diferență POS", () => {
  assert.match(updateLineNote({ status: "kept", keptPromise: true, promoBps: 1000, currentPromoBps: null, currentLineTotalCents: 10000 }), /se păstrează reducerea promisă 10%.*fără reducere acum: 100 lei/);
  assert.equal(updateLineNote({ status: "new", promoBps: null }), "preț curent");
  assert.equal(updateLineNote({ status: "kept", keptPromise: false }), "");
  assert.match(updateLineNote({ status: "kept", posPriceDiffers: true }), /POS diferă/);
});

test("blocare: cantitate mărită cu preț diferit - explicație clară", () => {
  const t = blockedText({ title: "Cană", savedQuantity: 1, savedUnitCents: 4050, savedPromoBps: 1000, currentUnitCents: 4500, currentPromoBps: null });
  assert.match(t, /„Cană”: rezervarea are 1 buc\. la 40,50 lei\/bucată \(reducere 10%\), iar prețul curent este 45 lei\/bucată\. Bucățile/);
  assert.match(t, /păstrează 1 buc\./);
});

test("corpul cererii: liniile existente + accesoriile adăugate (fără dubluri)", () => {
  const lines = [
    { id: "l1", kind: "PRODUCT", inventoryItemId: "i1" },
    { id: "l2", kind: "PACKAGING", packagingId: "bag" },
    { id: "l3", kind: "PRODUCT", inventoryItemId: "i2" },
  ];
  const body = updateBody(lines, { l1: 1, l2: 2, l3: 0 }, { letter: 3, bag: 5, card: 0 });
  assert.deepEqual(body, { items: [{ id: "i1", quantity: 1 }], packaging: [{ id: "bag", quantity: 2 }, { id: "letter", quantity: 3 }] });
});
