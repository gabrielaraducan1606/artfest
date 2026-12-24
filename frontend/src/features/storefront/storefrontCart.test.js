import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CART_LINES,
  addLine,
  cartStorageKey,
  countItems,
  lineKey,
  linesForServer,
  readCart,
  reconcileWithServer,
  removeLine,
  serverLineFor,
  setLineQty,
  writeCart,
} from "./storefrontCart.js";

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k), map };
}

test("chei separate: fiecare domeniu, iar previzualizarea separat de coșul clienților și de marketplace", () => {
  const a = cartStorageKey({ mode: "public", host: "Atelier-A-Test.ro" });
  const b = cartStorageKey({ mode: "public", host: "alt-magazin.ro" });
  const p = cartStorageKey({ mode: "preview", serviceId: "s1" });
  assert.equal(a, "artfest:storefront-cart:atelier-a-test.ro");
  assert.notEqual(a, b);
  assert.equal(p, "artfest:storefront-cart:preview:s1");
  for (const key of [a, b, p]) assert.notEqual(key, "guest_cart", "coșul marketplace-ului nu e folosit");

  const storage = memoryStorage();
  writeCart(a, addLine([], { productId: "p1", qty: 1 }).lines, { storage });
  assert.equal(readCart(a, { storage }).length, 1);
  assert.deepEqual([readCart(b, { storage }), readCart(p, { storage })], [[], []]);
});

test("aceeași configurație se adună; variante / personalizare diferite = linii diferite", () => {
  let lines = addLine([], { productId: "p1", qty: 2, selectedOptions: { culoare: "rosu" } }).lines;
  lines = addLine(lines, { productId: "p1", qty: 1, selectedOptions: { culoare: "rosu", gol: "" } }).lines;
  lines = addLine(lines, { productId: "p1", qty: 1, selectedOptions: { culoare: "verde" } }).lines;
  lines = addLine(lines, { productId: "p1", qty: 1, selectedOptions: { culoare: "rosu" }, customAnswers: { nume: "Ana" } }).lines;
  assert.deepEqual(lines.map((l) => l.qty), [1, 1, 3]);
  assert.equal(countItems(lines), 5);
  assert.equal(lineKey({ productId: "p", selectedOptions: { b: "2", a: "1" } }), lineKey({ productId: "p", selectedOptions: { a: "1", b: "2" } }));

  lines = setLineQty(lines, lines[2].key, 500);
  assert.equal(lines[2].qty, 99, "maximum 99");
  lines = removeLine(lines, lines[0].key);
  assert.equal(lines.length, 2);
  const full = Array.from({ length: MAX_CART_LINES }, (_, i) => addLine([], { productId: `p${i}` }).lines[0]);
  assert.deepEqual([addLine(full, { productId: "nou" }).added, addLine(full, { productId: "nou" }).reason], [false, "too_many"]);
});

test("stocare stricată / altă versiune / indisponibilă: coș gol, fără erori", () => {
  const storage = memoryStorage();
  const key = cartStorageKey({ mode: "public", host: "x.ro" });
  storage.setItem(key, "{nu e json");
  assert.deepEqual(readCart(key, { storage }), []);
  storage.setItem(key, JSON.stringify({ v: 999, lines: [{ productId: "p" }] }));
  assert.deepEqual(readCart(key, { storage }), []);
  storage.setItem(key, JSON.stringify({ v: 1, lines: [{ productId: "p", qty: "abc", seenUnitPriceCents: -5 }, { qty: 3 }] }));
  assert.deepEqual(readCart(key, { storage }).map((l) => [l.productId, l.qty, l.seenUnitPriceCents]), [["p", 1, null]]);
  const blocked = { getItem: () => { throw new Error("blocat"); }, setItem: () => { throw new Error("blocat"); }, removeItem: () => {} };
  assert.deepEqual(readCart(key, { storage: blocked }), []);
  assert.equal(writeCart(key, [{ productId: "p", qty: 1 }], { storage: blocked }), false);
});

test("serverul decide: cantitatea redusă și prețul actual devin starea păstrată; liniile indisponibile rămân vizibile", () => {
  let lines = addLine([], { productId: "a", qty: 5, seenUnitPriceCents: 1000 }).lines;
  lines = addLine(lines, { productId: "b", qty: 1 }).lines;
  const sent = linesForServer(lines);
  assert.deepEqual(Object.keys(sent[0]).sort(), ["clientKey", "customAnswers", "productId", "qty", "repeatedGroupAnswers", "seenUnitPriceCents", "selectedOptions"]);
  const server = [
    { clientKeys: [lines[0].key], status: "unavailable", qty: 0 },
    { clientKeys: [lines[1].key], status: "adjusted", qty: 2, unitPriceCents: 1200 },
  ];
  const next = reconcileWithServer(lines, server);
  assert.deepEqual(next.map((l) => [l.productId, l.qty, l.seenUnitPriceCents]), [["b", 1, null], ["a", 2, 1200]]);
  assert.equal(serverLineFor(lines[0], server).status, "unavailable");
  assert.equal(serverLineFor({ key: "altceva" }, server), null);
});
