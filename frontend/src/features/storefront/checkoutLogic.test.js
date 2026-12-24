import test from "node:test";
import assert from "node:assert/strict";
import { EMPTY_CHECKOUT_FORM, checkoutKeyFor, clearCheckoutKey, missingFields, photoQuantityNote, placeOrderBody, readOrderToken } from "./checkoutLogic.js";

const memory = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
};

test("cheia de idempotență: aceeași la dublu-clic, nouă după modificare / după comandă, separată pe magazin", () => {
  const s = memory();
  const k = checkoutKeyFor("a.ro", "x", s);
  assert.match(k, /^[a-f0-9]{48}$/);
  assert.equal(checkoutKeyFor("a.ro", "x", s), k);
  assert.notEqual(checkoutKeyFor("b.ro", "x", s), k);
  assert.notEqual(checkoutKeyFor("a.ro", "y", s), k);
  const before = checkoutKeyFor("a.ro", "y", s);
  clearCheckoutKey("a.ro", s);
  assert.notEqual(checkoutKeyFor("a.ro", "y", s), before);
});

test("tokenul comenzii: din fragment, apoi din sesiune; valorile invalide sunt ignorate", () => {
  const s = memory();
  const t = "ab".repeat(32);
  assert.deepEqual(readOrderToken("o1", `#t=${t}`, s), { token: t, fromHash: true });
  assert.deepEqual(readOrderToken("o1", "", s), { token: t, fromHash: false });
  assert.equal(readOrderToken("o2", "", s).token, null);
  assert.equal(readOrderToken("o2", "#t=scurt", s).token, null);
});

test("câmpurile obligatorii și cererea: firma cere date în plus, fără prețuri sau canal trimise de browser", () => {
  const keys = (f) => missingFields(f).map((m) => m.key);
  assert.equal(keys(EMPTY_CHECKOUT_FORM).length, 7);
  assert.ok(keys({ ...EMPTY_CHECKOUT_FORM, customerType: "PJ" }).includes("companyCui"));
  const body = placeOrderBody({ form: { ...EMPTY_CHECKOUT_FORM, county: "CJ" }, lines: [{ key: "k", productId: "p", qty: 1 }], selection: {}, paymentMethod: "COD", acceptedDocuments: ["tos"], expectedTotalCents: 100, idempotencyKey: "i" });
  assert.equal(body.address.county, "CJ");
  assert.equal(body.billingAddress, null);
  assert.ok(!("salesChannel" in body) && !("total" in body));
});

test("nota fotografii față de bucăți: ca în coșul marketplace", () => {
  const line = (title, photoCount) => ({ photoCount, product: { title } });
  assert.match(photoQuantityNote(line("Magnet foto", 3), 1), /3 fotografii pentru 1 produs/);
  assert.equal(photoQuantityNote(line("Magnet foto", 3), 3), null);
  assert.equal(photoQuantityNote(line("Colaj foto", 5), 1), null);
});

test("plata cu cardul: întoarcerea din Stripe nu înseamnă „plătit”", async () => {
  const { orderPaymentNotice, paymentReturnParam } = await import("./checkoutLogic.js");
  assert.equal(paymentReturnParam("?plata=confirmare"), "confirmare");
  assert.equal(paymentReturnParam("?plata=altceva"), null);
  const awaiting = { state: "awaiting", canPay: true };
  const back = orderPaymentNotice(awaiting, "confirmare");
  assert.deepEqual([back.title, back.poll, back.showPay], ["Confirmăm plata…", true, false]);
  const waited = orderPaymentNotice(awaiting, "confirmare", { waitedOut: true });
  assert.deepEqual([waited.poll, waited.showPay], [false, true]);
  const cancelled = orderPaymentNotice(awaiting, "anulata");
  assert.match(cancelled.message, /Nu s-a încasat nimic/);
  assert.equal(cancelled.showPay, true);
  assert.equal(orderPaymentNotice({ state: "paid" }, "confirmare").title, "Mulțumim! Plata a fost confirmată.");
  assert.equal(orderPaymentNotice({ state: "cod" }, null).title, null);
  assert.equal(orderPaymentNotice({ state: "awaiting", canPay: false }, null).showPay, false);
});

test("plata cu cardul: termenul de plată apare doar când serverul îl trimite (regulă activă)", async () => {
  const { orderPaymentNotice } = await import("./checkoutLogic.js");
  assert.equal(orderPaymentNotice({ state: "awaiting", canPay: true }, null).deadline, null);
  const withDeadline = orderPaymentNotice({ state: "awaiting", canPay: true, payUntil: "2026-12-21T12:30:00.000Z" }, "anulata");
  assert.match(withDeadline.deadline, /14:30/);
});
