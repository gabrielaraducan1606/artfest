// backend/src/config/localStripeTest.js
//
// „Mediu local DEV verificat” pentru testarea abonamentelor cu Stripe TEST, FĂRĂ variabile noi în .env.
// Toate condițiile trebuie îndeplinite:
//   - procesul NU rulează pe un server publicat (Render / Vercel) și NODE_ENV este exact "development";
//   - cheia Stripe este de TEST (sk_test_);
//   - aplicația (APP_URL) este pe localhost;
//   - baza de date este DEV: DATABASE_URL și DIRECT_URL (când e setat) indică localhost sau endpointul
//     Neon DEV cunoscut, niciodată endpointul de PRODUCȚIE (orice altă bază => modul automat rămâne oprit).
// Pe DEV, prețurile planurilor sunt identificatori Stripe TEST: pe o bază de producție (prețuri LIVE)
// plata s-ar opri oricum la verificarea prețului (resolvePrice -> plan_not_configured).
//
// În acest mediu devin IMPLICITE (o variabilă setată explicit are întotdeauna prioritate):
//   - cumpărarea Pro / Business în test        (SUBSCRIPTIONS_TEST_PURCHASE=false o oprește);
//   - emailurile simulate, netrimise           (MAIL_PROVIDER=smtp|resend le trimite real);
//   - facturile de probă, fără SmartBill       (SUBSCRIPTION_INVOICING_MODE setat explicit are prioritate);
//   - secretul webhook al Stripe CLI           (scripts/stripeListen.mjs -> .env.stripe-cli, ignorat de git).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function isDeployedServer(env = process.env) {
  if (String(env.NODE_ENV ?? "").trim().toLowerCase() === "production") return true;
  return Boolean(env.RENDER || env.RENDER_SERVICE_ID || env.VERCEL || env.VERCEL_ENV);
}

function isLocalhostUrl(value) {
  try {
    const { hostname } = new URL(String(value || ""));
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

/* ---------- baza de date: doar DEV ---------- */

// Primul segment al hostului Neon (fără „-pooler”). Nu sunt credențiale: doar identifică proiectul.
const DEV_DATABASE_ENDPOINTS = ["ep-damp-dust"];
const PRODUCTION_DATABASE_ENDPOINTS = ["ep-green-star"];

function databaseHost(value) {
  try {
    return new URL(String(value || "")).hostname.toLowerCase();
  } catch {
    return null;
  }
}

const matchesEndpoint = (host, endpoints) => endpoints.some((ep) => host === ep || host.startsWith(`${ep}-`) || host.startsWith(`${ep}.`));

const databaseUrls = (env) => [env.DATABASE_URL, env.DIRECT_URL].filter((v) => String(v || "").trim());

/** Una dintre conexiuni indică baza de PRODUCȚIE. */
export function usesProductionDatabase(env = process.env) {
  return databaseUrls(env).some((url) => {
    const host = databaseHost(url);
    return Boolean(host && matchesEndpoint(host, PRODUCTION_DATABASE_ENDPOINTS));
  });
}

/** Toate conexiunile indică o bază DEV (localhost sau endpointul Neon DEV); fără DATABASE_URL => nu. */
export function usesDevDatabase(env = process.env) {
  if (!String(env.DATABASE_URL || "").trim()) return false;
  return databaseUrls(env).every((url) => {
    const host = databaseHost(url);
    if (!host) return false;
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") return true;
    return matchesEndpoint(host, DEV_DATABASE_ENDPOINTS) && !matchesEndpoint(host, PRODUCTION_DATABASE_ENDPOINTS);
  });
}

/** @returns {boolean} */
export function isVerifiedLocalStripeTest(env = process.env) {
  return (
    usesDevDatabase(env) &&
    !isDeployedServer(env) &&
    String(env.NODE_ENV ?? "").trim() === "development" &&
    String(env.STRIPE_SECRET_KEY || "").startsWith("sk_test_") &&
    isLocalhostUrl(env.APP_URL)
  );
}

/** Motivele pentru care mediul NU e considerat local verificat (pentru mesajele scripturilor). */
export function localStripeTestProblems(env = process.env) {
  const problems = [];
  if (isDeployedServer(env)) problems.push("rulează pe un server publicat sau în producție");
  if (String(env.NODE_ENV ?? "").trim() !== "development") problems.push("NODE_ENV nu este development");
  if (!String(env.STRIPE_SECRET_KEY || "").startsWith("sk_test_")) problems.push("STRIPE_SECRET_KEY nu este o cheie de test");
  if (!isLocalhostUrl(env.APP_URL)) problems.push("APP_URL nu este pe localhost");
  if (usesProductionDatabase(env)) problems.push("baza de date este cea de PRODUCȚIE");
  else if (!usesDevDatabase(env)) problems.push("baza de date nu este recunoscută ca DEV (localhost sau endpointul Neon DEV)");
  return problems;
}

/** Cumpărarea Pro / Business în Stripe TEST: explicit cu SUBSCRIPTIONS_TEST_PURCHASE, altfel implicit local. */
export function testPurchaseEnabled(env = process.env) {
  const explicit = String(env.SUBSCRIPTIONS_TEST_PURCHASE ?? "").trim().toLowerCase();
  if (explicit === "false" || explicit === "0" || explicit === "off") return false;
  // explicit: regula dinainte (cheie de test, în afara producției) + niciodată pe baza de producție
  if (explicit === "true") {
    return env.NODE_ENV !== "production" && String(env.STRIPE_SECRET_KEY || "").startsWith("sk_test_") && !usesProductionDatabase(env);
  }
  return isVerifiedLocalStripeTest(env);
}

/* ---------- Stripe CLI: secretul webhook local ---------- */


// backend/.env.stripe-cli: scris de `npm run stripe:listen`; ignorat de git (.env.*)
export const STRIPE_CLI_SECRET_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.env.stripe-cli");

/** Secretul `stripe listen` salvat local; null în afara mediului local verificat sau fără fișier. */
export function localCliWebhookSecret(env = process.env, file = STRIPE_CLI_SECRET_FILE) {
  if (!isVerifiedLocalStripeTest(env)) return null;
  try {
    const match = /^STRIPE_CLI_WEBHOOK_SECRET=(whsec_[A-Za-z0-9]+)\s*$/m.exec(fs.readFileSync(file, "utf8"));
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/** Secretele cu care se verifică semnătura webhookului: cel din .env + (doar local) cel al Stripe CLI. */
export function webhookSecrets(env = process.env, file = STRIPE_CLI_SECRET_FILE) {
  return [...new Set([env.STRIPE_WEBHOOK_SECRET, localCliWebhookSecret(env, file)].filter(Boolean))];
}
