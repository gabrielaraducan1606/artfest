// backend/src/testing/testIsolation.js
//
// Izolarea testelor automate de cheile și serviciile externe reale (aprobat 2026-12-15).
//
// Se aplică EXCLUSIV proceselor de test:
//  - preload-ul src/testing/testIsolation.preload.mjs (runner-ul scripts/runBackendTestsChunked.mjs și
//    `npm run test:backend:file`) golește cheile externe ÎNAINTE de orice import și blochează rețeaua;
//  - opririle ferme assertTestSafeDatabaseUrl / assertTestSafeStripeKey (din db.js și lib/stripe.js) sunt
//    active doar când procesul rulează sub `node --test` (NODE_TEST_CONTEXT, setat de runner-ul Node) și
//    nu fac nimic în aplicația normală.
//
// De ce e nevoie de preload: `@prisma/client` încarcă .env la import, dar NU suprascrie o variabilă deja
// definită (nici una goală). Valorile goale puse înainte de import rămân goale.
//
// Rulări de integrare explicite (opt-in), controlate:
//  - Stripe TEST: ARTFEST_TEST_STRIPE=1 -> doar chei sk_test_/rk_test_; o cheie LIVE oprește procesul;
//  - PostgreSQL local: *_PG_URL / AI_WALLET_TEST_DATABASE_URL doar spre 127.0.0.1/localhost, cu „test” în
//    numele bazei (fiecare test opt-in își verifică și el baza).

/** Chei și conturi ale serviciilor externe: în teste sunt goale (fără apeluri reale). */
export const EXTERNAL_SECRET_KEYS = Object.freeze([
  "OPENAI_API_KEY",
  "RESEND_API_KEY",
  "STRIPE_SECRET_KEY",
  "SMARTBILL_TOKEN",
  "SMARTBILL_EMAIL",
  "SAMEDAY_USERNAME",
  "SAMEDAY_PASSWORD",
  "SAMEDAY_API_PASSWORD",
  "SAMEDAY_CLIENT_ID",
  "SAMEDAY_CLIENT_SECRET",
  "SMTP_USER_ADMIN",
  "SMTP_USER_CONTACT",
  "SMTP_USER_NOREPLY",
  "SMTP_USER_SUPPORT",
  "SMTP_PASS_ADMIN",
  "SMTP_PASS_CONTACT",
  "SMTP_PASS_NOREPLY",
  "SMTP_PASS_SUPPORT",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "ADMIN_MONITOR_TOKEN",
  "DOTENV_KEY",
]);

/** Variabilele opt-in pentru PostgreSQL local de test. */
export const LOCAL_PG_OPT_IN_KEYS = Object.freeze([
  "LAUNCH_OFFER_PG_URL",
  "MARKETPLACE_PG_URL",
  "DOMAINS_PG_URL",
  "CADOU_PG_URL",
  "PLAN_SERVICES_PG_URL",
  "COMMISSION_POLICY_PG_URL",
  "AI_WALLET_TEST_DATABASE_URL",
]);

/**
 * Cheie Stripe substitut, nefuncțională: clientul Stripe se poate construi la import (biblioteca refuză o cheie
 * goală), dar orice apel e blocat de rețea și ar fi respins de Stripe. Intenționat NU începe cu sk_test_, ca
 * aplicația să nu deducă un mediu local Stripe TEST (config/localStripeTest.js).
 */
export const ISOLATED_STRIPE_KEY = "sk_artfest_isolated_no_network";

/** Bază inexistentă (port 1, conexiune refuzată imediat): implicită în teste. */
export const ISOLATED_DATABASE_URL = "postgresql://artfest_test:isolated@127.0.0.1:1/artfest_test_isolated";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0", "::"]);
const STRIPE_HOSTS = new Set(["api.stripe.com", "files.stripe.com"]);

export function isTestProcess(env = process.env) {
  return Boolean(env.NODE_TEST_CONTEXT);
}

export function isLocalHost(host) {
  const h = String(host ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return LOCAL_HOSTS.has(h) || LOCAL_HOSTS.has(`[${h}]`);
}

function hostOf(url) {
  try {
    return new URL(String(url)).hostname;
  } catch {
    return null;
  }
}

/** URL PostgreSQL permis în teste: doar pe mașina locală. */
export function isLocalDatabaseUrl(url) {
  const host = hostOf(url);
  return host != null && isLocalHost(host);
}

/** URL pentru testele opt-in: local ȘI cu „test” în numele bazei. */
export function isLocalTestDatabaseUrl(url) {
  if (!isLocalDatabaseUrl(url)) return false;
  try {
    return /test/i.test(new URL(String(url)).pathname);
  } catch {
    return false;
  }
}

export function stripeKeyMode(key) {
  const k = String(key ?? "").trim();
  if (!k) return "none";
  if (/^(sk|rk)_test_/.test(k)) return "test";
  if (/^(sk|rk)_live_/.test(k)) return "live";
  return "unknown";
}

export class TestIsolationError extends Error {
  constructor(message) {
    super(`[test-isolation] ${message}`);
    this.name = "TestIsolationError";
  }
}

/** Valoarea unei chei din conținutul unui fișier .env (doar citire; fișierul nu se modifică). */
export function readDotenvValue(text, key) {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || m[1] !== key) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    return v;
  }
  return undefined;
}

/**
 * Aplică regulile pe env (mutație) și întoarce politica de rețea.
 * readDotenv(key) e folosit doar pentru Stripe TEST opt-in (cheia locală, verificată că e de test).
 */
export function applyTestIsolation(env = process.env, { readDotenv = () => undefined } = {}) {
  const stripeOptIn = env.ARTFEST_TEST_STRIPE === "1";

  // 1) PostgreSQL: doar local; orice altă bază (DEV / producție) e înlocuită cu una inexistentă
  for (const key of ["DATABASE_URL", "DIRECT_URL"]) {
    if (!(env[key] && isLocalDatabaseUrl(env[key]))) env[key] = ISOLATED_DATABASE_URL;
  }
  for (const key of LOCAL_PG_OPT_IN_KEYS) {
    if (env[key] && !isLocalTestDatabaseUrl(env[key])) {
      throw new TestIsolationError(`${key} trebuie să fie o bază LOCALĂ de test (127.0.0.1/localhost, „test” în nume).`);
    }
  }

  // 2) cheile externe: goale (definite), ca .env-ul să nu le mai poată încărca
  let stripeKey = stripeOptIn ? env.STRIPE_SECRET_KEY || readDotenv("STRIPE_SECRET_KEY") || "" : "";
  if (stripeOptIn) {
    const mode = stripeKeyMode(stripeKey);
    if (mode !== "test") {
      throw new TestIsolationError(
        mode === "live"
          ? "ARTFEST_TEST_STRIPE=1 cu o cheie Stripe LIVE: refuzat."
          : "ARTFEST_TEST_STRIPE=1 cere o cheie Stripe TEST (sk_test_/rk_test_)."
      );
    }
  }
  for (const key of EXTERNAL_SECRET_KEYS) env[key] = "";
  env.STRIPE_SECRET_KEY = stripeOptIn ? stripeKey : ISOLATED_STRIPE_KEY;
  env.STRIPE_API_KEY = stripeOptIn ? stripeKey : "";

  // 3) emailul: server SMTP inexistent local (Resend e oricum fără cheie)
  env.SMTP_HOST = "127.0.0.1";
  env.SMTP_PORT = "1";

  // 4) operațiuni live explicite: oprite
  env.COURIER_AWB_LIVE_ENABLED = "";
  env.SUBSCRIPTION_INVOICING_MODE = env.SUBSCRIPTION_INVOICING_MODE === "live" ? "off" : env.SUBSCRIPTION_INVOICING_MODE || "";

  // .env-ul local are NODE_ENV=development, care (cu baza locală) activează modurile locale ale aplicației:
  // cumpărare Stripe TEST, publicare de test (config/localTestEnvironment.js). În procesele de test rămâne
  // gol (definit, ca .env să nu-l poată seta); testul care are nevoie de un mediu anume îl setează explicit.
  // Excepție: rularea explicită Stripe TEST (ARTFEST_TEST_STRIPE=1) păstrează mediul local, ca înainte.
  if (!stripeOptIn && (env.NODE_ENV === undefined || env.NODE_ENV === "development")) env.NODE_ENV = "";

  env.ARTFEST_TEST_ISOLATION = "1";
  return { allowStripe: stripeOptIn };
}

/** Hostul extern e permis de politica de rețea a testelor? */
export function isNetworkHostAllowed(host, { allowStripe = false } = {}) {
  if (!host || isLocalHost(host)) return true;
  return allowStripe && STRIPE_HOSTS.has(String(host).toLowerCase());
}

/** Oprire fermă (db.js): în procesele de test, Prisma nu se conectează la o bază care nu e locală. */
export function assertTestSafeDatabaseUrl(env = process.env) {
  if (!isTestProcess(env)) return;
  for (const key of ["DATABASE_URL", "DIRECT_URL"]) {
    if (env[key] && !isLocalDatabaseUrl(env[key])) {
      throw new TestIsolationError(
        `${key} indică o bază externă (DEV / producție) într-un proces de test. Rulează testele cu preload-ul ` +
          "src/testing/testIsolation.preload.mjs (npm run test:backend:file) sau setează o bază locală de test."
      );
    }
  }
}

/** Oprire fermă (lib/stripe.js): în procesele de test, o cheie Stripe LIVE nu se folosește niciodată. */
export function assertTestSafeStripeKey(key, env = process.env) {
  if (!isTestProcess(env)) return;
  if (stripeKeyMode(key) === "live") {
    throw new TestIsolationError("cheie Stripe LIVE într-un proces de test: refuzat.");
  }
}
