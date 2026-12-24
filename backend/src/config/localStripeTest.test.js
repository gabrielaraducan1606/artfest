// Mediul local DEV verificat (Stripe TEST): ce devine implicit local și ce rămâne blocat în producție.
// Rulare: node --test src/config/localStripeTest.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isVerifiedLocalStripeTest, localCliWebhookSecret, localStripeTestProblems, testPurchaseEnabled, webhookSecrets } from "./localStripeTest.js";
import { invoicingSettings } from "./subscriptionInvoicing.js";

const DEV_DB = "postgresql://u:p@ep-damp-dust-x1-pooler.c-3.eu-central-1.aws.neon.tech/neondb";
const PROD_DB = "postgresql://u:p@ep-green-star-y2-pooler.c-3.eu-central-1.aws.neon.tech/neondb";
const LOCAL = {
  NODE_ENV: "development",
  STRIPE_SECRET_KEY: "sk_test_abc",
  APP_URL: "http://localhost:5173",
  STRIPE_WEBHOOK_SECRET: "whsec_env",
  DATABASE_URL: DEV_DB,
  DIRECT_URL: DEV_DB.replace("-pooler", ""),
};

test("local verificat: doar development + sk_test_ + APP_URL localhost + nu pe Render/Vercel", () => {
  assert.equal(isVerifiedLocalStripeTest(LOCAL), true);
  assert.equal(isVerifiedLocalStripeTest({ ...LOCAL, APP_URL: "http://127.0.0.1:5173" }), true);
  assert.equal(isVerifiedLocalStripeTest({ ...LOCAL, DATABASE_URL: "postgresql://u:p@localhost:5432/artfest", DIRECT_URL: "" }), true, "Postgres local");
  assert.deepEqual(localStripeTestProblems({ ...LOCAL, DATABASE_URL: PROD_DB }), ["baza de date este cea de PRODUCȚIE"]);
  for (const [why, env] of [
    ["producție", { ...LOCAL, NODE_ENV: "production" }],
    ["NODE_ENV lipsă", { ...LOCAL, NODE_ENV: undefined }],
    ["cheie LIVE", { ...LOCAL, STRIPE_SECRET_KEY: "sk_live_abc" }],
    ["fără cheie", { ...LOCAL, STRIPE_SECRET_KEY: "" }],
    ["APP_URL public", { ...LOCAL, APP_URL: "https://artfest.ro" }],
    ["APP_URL lipsă", { ...LOCAL, APP_URL: "" }],
    ["Render", { ...LOCAL, RENDER: "true" }],
    ["Render service", { ...LOCAL, RENDER_SERVICE_ID: "srv-1" }],
    ["Vercel", { ...LOCAL, VERCEL: "1" }],
    ["bază de producție", { ...LOCAL, DATABASE_URL: PROD_DB }],
    ["DIRECT_URL de producție", { ...LOCAL, DIRECT_URL: PROD_DB }],
    ["bază necunoscută", { ...LOCAL, DATABASE_URL: "postgresql://u:p@db.example.com/x", DIRECT_URL: "" }],
    ["fără DATABASE_URL", { ...LOCAL, DATABASE_URL: "", DIRECT_URL: "" }],
    ["URL invalid", { ...LOCAL, DATABASE_URL: "nu-e-url" }],
  ]) {
    assert.equal(isVerifiedLocalStripeTest(env), false, why);
  }
});

test("cumpărarea în test: implicită local, oprită explicit cu false, niciodată în producție sau cu cheie LIVE", () => {
  assert.equal(testPurchaseEnabled(LOCAL), true);
  assert.equal(testPurchaseEnabled({ ...LOCAL, SUBSCRIPTIONS_TEST_PURCHASE: "false" }), false);
  assert.equal(testPurchaseEnabled({ ...LOCAL, RENDER: "true" }), false);
  assert.equal(testPurchaseEnabled({ ...LOCAL, NODE_ENV: "production", SUBSCRIPTIONS_TEST_PURCHASE: "true" }), false);
  assert.equal(testPurchaseEnabled({ ...LOCAL, STRIPE_SECRET_KEY: "sk_live_x", SUBSCRIPTIONS_TEST_PURCHASE: "true" }), false);
  assert.equal(testPurchaseEnabled({ ...LOCAL, DATABASE_URL: PROD_DB }), false, "baza de producție: fără mod automat");
  assert.equal(testPurchaseEnabled({ ...LOCAL, DATABASE_URL: PROD_DB, SUBSCRIPTIONS_TEST_PURCHASE: "true" }), false, "nici explicit");
  // regula explicită dinainte rămâne neschimbată
  assert.equal(testPurchaseEnabled({ NODE_ENV: "staging", STRIPE_SECRET_KEY: "sk_test_x", SUBSCRIPTIONS_TEST_PURCHASE: "true" }), true);
  assert.equal(testPurchaseEnabled({ NODE_ENV: "staging", STRIPE_SECRET_KEY: "sk_test_x" }), false);
});

test("facturile: implicit simulate local; setarea explicită are prioritate; producția nu simulează", () => {
  assert.equal(invoicingSettings(LOCAL).mode, "simulate");
  assert.equal(invoicingSettings({ ...LOCAL, SUBSCRIPTION_INVOICING_MODE: "off" }).mode, "off");
  assert.equal(invoicingSettings({ ...LOCAL, APP_URL: "https://artfest.ro" }).mode, "off");
  assert.equal(invoicingSettings({ NODE_ENV: "production", SUBSCRIPTION_INVOICING_MODE: "simulate" }).mode, "record");
  assert.equal(invoicingSettings({ NODE_ENV: "production" }).mode, "off");
});

test("secretul Stripe CLI: acceptat doar local, citit din fișierul scris de stripe:listen", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stripe-cli-"));
  const file = path.join(dir, ".env.stripe-cli");
  try {
    assert.equal(localCliWebhookSecret(LOCAL, file), null, "fără fișier");
    fs.writeFileSync(file, "# comentariu\nSTRIPE_CLI_WEBHOOK_SECRET=whsec_cli123\n");
    assert.equal(localCliWebhookSecret(LOCAL, file), "whsec_cli123");
    assert.deepEqual(webhookSecrets(LOCAL, file), ["whsec_env", "whsec_cli123"]);
    assert.deepEqual(webhookSecrets({ ...LOCAL, NODE_ENV: "production" }, file), ["whsec_env"], "producția ignoră fișierul");
    assert.deepEqual(webhookSecrets({ ...LOCAL, RENDER: "1" }, file), ["whsec_env"]);
    fs.writeFileSync(file, "STRIPE_CLI_WEBHOOK_SECRET=nu-e-secret\n");
    assert.equal(localCliWebhookSecret(LOCAL, file), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
