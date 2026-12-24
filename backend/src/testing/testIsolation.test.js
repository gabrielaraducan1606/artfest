// Izolarea testelor de serviciile externe reale (src/testing/testIsolation.js + preload).
// Fără rețea: subprocesele importă doar module locale; nicio cheie reală nu e afișată.
//
// Rulare: node --test src/testing/testIsolation.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  EXTERNAL_SECRET_KEYS,
  ISOLATED_DATABASE_URL,
  ISOLATED_STRIPE_KEY,
  applyTestIsolation,
  assertTestSafeDatabaseUrl,
  assertTestSafeStripeKey,
  isNetworkHostAllowed,
  readDotenvValue,
  stripeKeyMode,
} from "./testIsolation.js";

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const preload = pathToFileURL(path.join(backendDir, "src/testing/testIsolation.preload.mjs")).href;
const REMOTE = "postgresql://user:pw@ep-example.eu-central-1.aws.neon.tech/neondb?sslmode=require";

test("cheile externe devin goale (definite), baza externă e înlocuită cu una locală inexistentă", () => {
  const env = { OPENAI_API_KEY: "sk-real", RESEND_API_KEY: "re_x", SMARTBILL_TOKEN: "t", SMTP_PASS_ADMIN: "p", DATABASE_URL: REMOTE, DIRECT_URL: REMOTE };
  const policy = applyTestIsolation(env);
  for (const key of EXTERNAL_SECRET_KEYS.filter((k) => k !== "STRIPE_SECRET_KEY")) assert.equal(env[key], "", key);
  assert.equal(env.STRIPE_SECRET_KEY, ISOLATED_STRIPE_KEY, "substitut nefuncțional, nu cheia reală");
  assert.equal(env.DATABASE_URL, ISOLATED_DATABASE_URL);
  assert.equal(env.DIRECT_URL, ISOLATED_DATABASE_URL);
  assert.equal(env.SMTP_HOST, "127.0.0.1");
  assert.equal(policy.allowStripe, false);
  assert.equal(env.NODE_ENV, "", "fără modurile locale ale aplicației (publicare / cumpărare de test)");
  assert.equal(stripeKeyMode(env.STRIPE_SECRET_KEY), "unknown", "substitutul nu arată ca o cheie de test reală");
});

test("baza locală setată de test rămâne; opt-in PostgreSQL doar local și cu „test” în nume", () => {
  const env = { DATABASE_URL: "postgresql://postgres@127.0.0.1:55443/offer_test", MARKETPLACE_PG_URL: "postgresql://postgres@localhost:55443/domains_test" };
  applyTestIsolation(env);
  assert.equal(env.DATABASE_URL, "postgresql://postgres@127.0.0.1:55443/offer_test");

  assert.throws(() => applyTestIsolation({ LAUNCH_OFFER_PG_URL: REMOTE }), /LAUNCH_OFFER_PG_URL/);
  assert.throws(() => applyTestIsolation({ CADOU_PG_URL: "postgresql://postgres@127.0.0.1:55443/artfest" }), /CADOU_PG_URL/);
});

test("Stripe: implicit fără cheie; opt-in doar cu cheie TEST; cheia LIVE e refuzată", () => {
  assert.equal(stripeKeyMode("sk_test_abc"), "test");
  assert.equal(stripeKeyMode("rk_live_abc"), "live");

  const plain = { STRIPE_SECRET_KEY: "sk_test_abc" };
  applyTestIsolation(plain);
  assert.equal(plain.STRIPE_SECRET_KEY, ISOLATED_STRIPE_KEY, "fără opt-in, nici cheia de test reală nu rămâne");

  const optIn = { ARTFEST_TEST_STRIPE: "1", NODE_ENV: "development" };
  const policy = applyTestIsolation(optIn, { readDotenv: () => "sk_test_local" });
  assert.equal(optIn.STRIPE_SECRET_KEY, "sk_test_local");
  assert.equal(policy.allowStripe, true);
  assert.equal(optIn.NODE_ENV, "development", "rularea explicită Stripe TEST păstrează modul local");

  // fără opt-in: modurile locale ale aplicației (publicare / cumpărare de test) nu se activează din .env
  const devEnv = { NODE_ENV: "development" };
  applyTestIsolation(devEnv);
  assert.equal(devEnv.NODE_ENV, "");
  const explicitEnv = { NODE_ENV: "production" };
  applyTestIsolation(explicitEnv);
  assert.equal(explicitEnv.NODE_ENV, "production", "un mediu setat explicit de test rămâne");

  assert.throws(() => applyTestIsolation({ ARTFEST_TEST_STRIPE: "1" }, { readDotenv: () => "sk_live_x" }), /LIVE/);
  assert.throws(() => applyTestIsolation({ ARTFEST_TEST_STRIPE: "1", STRIPE_SECRET_KEY: "rk_live_x" }), /LIVE/);
  assert.throws(() => applyTestIsolation({ ARTFEST_TEST_STRIPE: "1" }), /TEST/);
});

test("rețeaua: doar localhost; Stripe doar cu opt-in; Vercel / Cloudflare / OpenAI / Resend niciodată", () => {
  for (const host of ["127.0.0.1", "localhost", "::1"]) assert.equal(isNetworkHostAllowed(host), true, host);
  for (const host of ["api.openai.com", "api.resend.com", "api.vercel.com", "api.cloudflare.com", "api.stripe.com", "ws.smartbill.ro"]) {
    assert.equal(isNetworkHostAllowed(host), false, host);
  }
  assert.equal(isNetworkHostAllowed("api.stripe.com", { allowStripe: true }), true);
  assert.equal(isNetworkHostAllowed("api.vercel.com", { allowStripe: true }), false);
});

test("opririle ferme acționează doar în procesele de test (aplicația normală nu e afectată)", () => {
  const app = { DATABASE_URL: REMOTE };
  assert.doesNotThrow(() => assertTestSafeDatabaseUrl(app));
  assert.doesNotThrow(() => assertTestSafeStripeKey("sk_live_x", app));

  const testProc = { NODE_TEST_CONTEXT: "child-v8", DATABASE_URL: REMOTE };
  assert.throws(() => assertTestSafeDatabaseUrl(testProc), /bază externă/);
  assert.throws(() => assertTestSafeStripeKey("sk_live_x", testProc), /LIVE/);
  assert.doesNotThrow(() => assertTestSafeStripeKey("sk_test_x", testProc));
  assert.doesNotThrow(() => assertTestSafeDatabaseUrl({ NODE_TEST_CONTEXT: "child-v8", DATABASE_URL: "postgresql://t@127.0.0.1:5/x" }));
});

test("citirea .env (doar citire): ghilimele și comentarii", () => {
  const text = 'A=1\nSTRIPE_SECRET_KEY="sk_test_q"\n# STRIPE_SECRET_KEY=sk_live_comentat\nB=x # comentariu\n';
  assert.equal(readDotenvValue(text, "STRIPE_SECRET_KEY"), "sk_test_q");
  assert.equal(readDotenvValue(text, "B"), "x");
  assert.equal(readDotenvValue(text, "LIPSA"), undefined);
});

function runNode(args, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  for (const [k, v] of Object.entries(extraEnv)) if (v === undefined) delete env[k];
  return spawnSync(process.execPath, args, { cwd: backendDir, env, encoding: "utf8", timeout: 60_000 });
}

test("preload real: după importul @prisma/client (care încarcă .env), cheile și baza rămân izolate; rețeaua e blocată", () => {
  const script = `
    await import("@prisma/client");
    const keys = ["OPENAI_API_KEY", "RESEND_API_KEY", "SMARTBILL_TOKEN", "SAMEDAY_PASSWORD"];
    const stripeIsolated = process.env.STRIPE_SECRET_KEY === "${ISOLATED_STRIPE_KEY}";
    let fetchBlocked = false, socketBlocked = false, dnsBlocked = false;
    try { await fetch("https://api.openai.com/v1/models"); } catch (e) { fetchBlocked = /test-isolation/.test(e.message); }
    const net = await import("node:net");
    await new Promise((resolve) => {
      const s = net.connect(443, "api.vercel.com");
      s.on("error", (e) => { socketBlocked = /test-isolation/.test(e.message); resolve(); });
      s.on("connect", () => { s.destroy(); resolve(); });
    });
    try { await (await import("node:dns")).promises.resolveTxt("_vercel.example.com"); } catch (e) { dnsBlocked = e.code === "ETESTISOLATION"; }
    console.log(JSON.stringify({
      empty: keys.every((k) => process.env[k] === "") && stripeIsolated,
      db: process.env.DATABASE_URL, direct: process.env.DIRECT_URL,
      fetchBlocked, socketBlocked, dnsBlocked,
    }));`;
  const r = runNode(["--import", preload, "--input-type=module", "-e", script], {
    DATABASE_URL: undefined, DIRECT_URL: undefined, OPENAI_API_KEY: undefined, RESEND_API_KEY: undefined,
    STRIPE_SECRET_KEY: undefined, ARTFEST_TEST_STRIPE: undefined, NODE_TEST_CONTEXT: undefined,
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.deepEqual(out, {
    empty: true, db: ISOLATED_DATABASE_URL, direct: ISOLATED_DATABASE_URL,
    fetchBlocked: true, socketBlocked: true, dnsBlocked: true,
  });
});

test("oprire fermă reală: db.js într-un proces de test cu bază externă => eroare, fără conexiune", () => {
  const r = runNode(["--input-type=module", "-e", 'await import("./src/db.js"); console.log("CONECTAT");'], {
    NODE_TEST_CONTEXT: "child-v8", DATABASE_URL: REMOTE, DIRECT_URL: REMOTE,
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /test-isolation/);
  assert.doesNotMatch(r.stdout, /CONECTAT/);
});

test("aplicația normală nu e atinsă: izolarea se aplică doar din preload-ul testelor", async () => {
  const fs = await import("node:fs");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const importers = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(m?js)$/.test(entry.name) && !/\.test\.m?js$/.test(entry.name)) {
        if (/applyTestIsolation\s*\(/.test(fs.readFileSync(full, "utf8")) && !full.endsWith(path.join("testing", "testIsolation.js"))) {
          importers.push(path.relative(root, full).split(path.sep).join("/"));
        }
      }
    }
  };
  walk(path.join(root, "src"));
  walk(path.join(root, "scripts"));
  assert.deepEqual(importers, ["src/testing/testIsolation.preload.mjs"]);
  // server.js nu încarcă preload-ul
  assert.equal(/testIsolation\.preload/.test(fs.readFileSync(path.join(root, "server.js"), "utf8")), false);
});
