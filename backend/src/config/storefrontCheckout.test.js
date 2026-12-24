import test from "node:test";
import assert from "node:assert/strict";
import { storefrontCheckoutFlags } from "./storefrontCheckout.js";
import { checkoutAvailability } from "../services/storefront/storefrontResponses.js";

const DEV = "postgresql://u:p@ep-damp-dust-x-pooler.aws.neon.tech/neondb";
const PROD = "postgresql://u:p@ep-green-star-x.aws.neon.tech/neondb";
const local = { NODE_ENV: "development", DATABASE_URL: DEV, DIRECT_URL: DEV };
const on = (env) => storefrontCheckoutFlags(env).placeEnabled;

test("local autorizat (DEV / localhost): pornit automat, marcat ca test; fără cheie Stripe de test cardul e oprit; emailurile oprite", () => {
  assert.deepEqual(storefrontCheckoutFlags(local), { placeEnabled: true, testMode: true, cardEnabled: false, samedayEnabled: false, emailsEnabled: false });
  assert.equal(storefrontCheckoutFlags({ ...local, STRIPE_SECRET_KEY: "sk_test_x" }).cardEnabled, true);
  assert.equal(on({ NODE_ENV: "development", DATABASE_URL: "postgresql://u@127.0.0.1:5432/x" }), true);
  assert.equal(checkoutAvailability({ env: local }).available, true);
  assert.equal(checkoutAvailability({ env: local, preview: true }).available, false);
});

test("oprire explicită, inclusiv local", () => {
  for (const v of ["0", "false", "off", "nu"]) assert.equal(on({ ...local, STOREFRONT_CHECKOUT_ENABLED: v }), false, v);
});

test("NODE_ENV singur nu ajunge: producție, bază necunoscută, conexiuni amestecate sau server publicat = oprit", () => {
  for (const env of [
    {},
    { NODE_ENV: "development" },
    { NODE_ENV: "development", DATABASE_URL: PROD },
    { NODE_ENV: "development", DATABASE_URL: "postgresql://u@ep-alta-baza.neon.tech/x" },
    { ...local, DIRECT_URL: PROD },
    { ...local, NODE_ENV: "production" },
    { ...local, NODE_ENV: "" },
    { ...local, RENDER: "true" },
    { ...local, VERCEL: "1" },
  ]) {
    assert.deepEqual([on(env), storefrontCheckoutFlags(env).testMode], [false, false], JSON.stringify(Object.keys(env)));
  }
  // pornit explicit în afara mediului local: nu devine mod de test (documentele provizorii rămân refuzate)
  assert.deepEqual(storefrontCheckoutFlags({ NODE_ENV: "production", DATABASE_URL: PROD, STOREFRONT_CHECKOUT_ENABLED: "1" }).testMode, false);
});

test("Sameday pe domeniul propriu: doar explicit (STOREFRONT_SAMEDAY_ENABLED=true) și doar cu plasarea pornită", () => {
  const sd = (env) => storefrontCheckoutFlags(env).samedayEnabled;
  assert.equal(sd(local), false);
  for (const v of ["1", "yes", "da", "TRUE "]) assert.equal(sd({ ...local, STOREFRONT_SAMEDAY_ENABLED: v }), v.trim().toLowerCase() === "true", v);
  assert.equal(sd({ ...local, STOREFRONT_SAMEDAY_ENABLED: "true" }), true);
  assert.equal(sd({ ...local, STOREFRONT_SAMEDAY_ENABLED: "true", STOREFRONT_CHECKOUT_ENABLED: "false" }), false);
  assert.equal(sd({ STOREFRONT_SAMEDAY_ENABLED: "true", NODE_ENV: "production" }), false);
});
