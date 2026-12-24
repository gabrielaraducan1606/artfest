// Plata cu cardul pe domeniul propriu: regula de pornire, întoarcerea din Stripe și starea plății (funcții pure).
// Fluxul complet (plasare, webhook, transfer, rambursare) e verificat pe o bază temporară, cu Stripe simulat.
// Rulare: npm run -s test:backend:file -- src/services/storefront/storefrontCardPayment.test.js

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://test:test@127.0.0.1:5/blocat";

import { test } from "node:test";
import assert from "node:assert/strict";
import { stripeCardKeyAllowed, storefrontCheckoutFlags } from "../../config/storefrontCheckout.js";
import { paymentView, storefrontReturnBase, storefrontReturnUrls } from "./storefrontCheckout.js";

const LOCAL = { NODE_ENV: "development", DATABASE_URL: "postgresql://u@localhost:5432/x", DIRECT_URL: "postgresql://u@localhost:5432/x" };

test("cardul pornește doar cu plasarea și, local, doar cu o cheie Stripe de TEST", () => {
  assert.equal(storefrontCheckoutFlags({ ...LOCAL, STRIPE_SECRET_KEY: "sk_test_abc" }).cardEnabled, true);
  assert.equal(storefrontCheckoutFlags({ ...LOCAL, STRIPE_SECRET_KEY: "sk_live_abc" }).cardEnabled, false, "cheie live local");
  assert.equal(storefrontCheckoutFlags({ ...LOCAL }).cardEnabled, false, "fără cheie");
  assert.equal(storefrontCheckoutFlags({ ...LOCAL, STRIPE_SECRET_KEY: "sk_test_abc", STOREFRONT_CHECKOUT_ENABLED: "0" }).cardEnabled, false, "plasare oprită");
  // producție: doar cu plasarea pornită explicit
  const prod = { NODE_ENV: "production", DATABASE_URL: "postgresql://u@db.example.com/x", STRIPE_SECRET_KEY: "sk_live_abc" };
  assert.equal(storefrontCheckoutFlags(prod).cardEnabled, false);
  assert.equal(storefrontCheckoutFlags({ ...prod, STOREFRONT_CHECKOUT_ENABLED: "1" }).cardEnabled, true);
  assert.equal(stripeCardKeyAllowed({ STRIPE_SECRET_KEY: "rk_test_x" }, { testMode: true }), true);
  // Sameday prin Artfest rămâne oprit pe domeniul propriu
  assert.equal(storefrontCheckoutFlags({ ...LOCAL, STRIPE_SECRET_KEY: "sk_test_abc" }).samedayEnabled, false);
});

test("întoarcerea din Stripe: doar domeniul verificat, tokenul doar în fragment", () => {
  assert.equal(storefrontReturnBase("magazin.ro"), "https://magazin.ro");
  assert.equal(storefrontReturnBase("magazin.ro", { testMode: true, env: { APP_URL: "http://localhost:5173" } }), "http://magazin.ro.localhost:5173");
  // în mediul de test, dar cu aplicația publicată: tot https pe domeniu
  assert.equal(storefrontReturnBase("magazin.ro", { testMode: true, env: { APP_URL: "https://artfest.ro" } }), "https://magazin.ro");
  for (const bad of ["", "evil.com/x", "a b.ro", "localhost", "magazin.ro@evil.com", "https://magazin.ro"]) {
    assert.throws(() => storefrontReturnBase(bad), /checkout_not_configured|nu este disponibilă/, bad);
  }
  const token = "a".repeat(64);
  const urls = storefrontReturnUrls("https://magazin.ro", "sf123", token);
  assert.equal(urls.successUrl, `https://magazin.ro/comanda/sf123?plata=confirmare#t=${token}`);
  assert.equal(urls.cancelUrl, `https://magazin.ro/comanda/sf123?plata=anulata#t=${token}`);
  assert.ok(!urls.successUrl.split("#")[0].includes(token), "tokenul nu e în query");
});

test("starea plății vine doar din baza de date (paidAt scris de webhook)", () => {
  const on = { cardEnabled: true };
  assert.deepEqual(paymentView({ paymentMethod: "COD", status: "PENDING" }, on), { method: "COD", state: "cod", canPay: false });
  assert.deepEqual(paymentView({ paymentMethod: "CARD", status: "PENDING", paidAt: null }, on), { method: "CARD", state: "awaiting", canPay: true });
  assert.equal(paymentView({ paymentMethod: "CARD", status: "PENDING", paidAt: null }, { cardEnabled: false }).canPay, false);
  const paidAt = new Date();
  assert.deepEqual(paymentView({ paymentMethod: "CARD", status: "PAID", paidAt }, on), { method: "CARD", state: "paid", paidAt, canPay: false });
  assert.equal(paymentView({ paymentMethod: "CARD", status: "CANCELLED", paidAt: null }, on).state, "cancelled");
  assert.equal(paymentView({ paymentMethod: "CARD", status: "CANCELLED", paidAt }, on).state, "refunded_or_cancelled");
});

test("termenul de plată (payUntil): doar cu regula de expirare activă; DRY_RUN / inactivă -> fără termen", () => {
  const createdAt = new Date("2026-12-21T10:00:00.000Z");
  const order = { paymentMethod: "CARD", status: "PENDING", paidAt: null, createdAt };
  const keep = { ...process.env };
  try {
    Object.assign(process.env, { CARD_PAYMENT_EXPIRY_ENABLED: "true", CARD_PAYMENT_EXPIRY_DRY_RUN: "true", CARD_PAYMENT_EXPIRY_START_AT: "2026-12-21T00:00:00.000Z" });
    assert.equal(paymentView(order, { cardEnabled: true }).payUntil, undefined, "DRY_RUN: nu promitem un termen neaplicat");
    process.env.CARD_PAYMENT_EXPIRY_DRY_RUN = "false";
    assert.equal(paymentView(order, { cardEnabled: true }).payUntil, "2026-12-21T12:00:00.000Z", "activă: 2 ore de la plasare");
    process.env.CARD_PAYMENT_EXPIRY_START_AT = "2026-12-22T00:00:00.000Z";
    assert.equal(paymentView(order, { cardEnabled: true }).payUntil, undefined, "comenzile de dinainte de START_AT nu primesc termen");
  } finally {
    for (const k of ["CARD_PAYMENT_EXPIRY_ENABLED", "CARD_PAYMENT_EXPIRY_DRY_RUN", "CARD_PAYMENT_EXPIRY_START_AT"]) {
      if (k in keep) process.env[k] = keep[k]; else delete process.env[k];
    }
  }
});
