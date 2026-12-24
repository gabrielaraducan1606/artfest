// backend/src/services/ai/aiCreditActivation.test.js
//
// Activarea viitoare a debitării creditelor AI (docs/credite-ai-analiza.md §16): se poate controla fără să
// afecteze asistentul gratuit (întrebări) sau operațiunile manuale. Fără bază de date, fără rețea, fără AI.
//   node --test src/services/ai/aiCreditActivation.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AI_CATEGORIES, AI_FEATURES, creditCostFor, isMeteredFeature } from "../../config/aiFeatures.js";
import { AI_ASSISTANT_LIMITED_PATHS, AI_ROUTE_FEATURES } from "../../middleware/aiRouteProtection.js";
import { isAiCreditDebitActive } from "./aiCreditFlags.js";
import { AiCreditsTemporarilyUnavailableError, AiCreditsUnavailableError, createMeteredOperations } from "./aiMeteredOperation.js";
import { meterAiRoute } from "./aiCreditMetering.js";
import { sanitizeAiSettingsPatch } from "./aiSettings.js";

const quiet = { warn() {} };
const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/* portofel fără credite: orice rezervare e refuzată; înregistrează apelurile */
function emptyWallet() {
  const calls = [];
  return {
    calls,
    reserve: async (a) => (calls.push(["reserve", a.feature]), { ok: false, reason: "no_credits", message: "Nu mai ai credite AI disponibile.", available: 0 }),
    commit: async () => (calls.push(["commit"]), { charged: 0 }),
    release: async () => (calls.push(["release"]), { ok: true }),
  };
}

const settingsWith = (featureCredits = {}) => ({ get: () => ({ featureCredits }) });

/* răspuns Express minimal pentru middleware */
function runMiddleware(mw, { vendorId = "v1" } = {}) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(body) { resolve({ blocked: true, status: this.statusCode, body }); return this; },
      on() {},
    };
    mw({ aiVendorId: vendorId, get: () => "" }, res, () => resolve({ blocked: false }));
  });
}

test("comutatorul global: oprit implicit, pornit doar explicit local, imposibil pe serverele publicate", () => {
  assert.equal(isAiCreditDebitActive({}), false);
  assert.equal(isAiCreditDebitActive({ AI_CREDIT_DEBIT: "on" }), true);
  for (const deployed of [{ NODE_ENV: "production" }, { RENDER: "1" }, { RENDER_SERVICE_ID: "x" }, { VERCEL: "1" }]) {
    assert.equal(isAiCreditDebitActive({ ...deployed, AI_CREDIT_DEBIT: "on" }), false);
  }
});

test("doar acțiunile furnizorului sunt taxabile; asistentul gratuit, cumpărătorii, influencerii și operațiunile interne costă 0", () => {
  for (const [key, f] of Object.entries(AI_FEATURES)) {
    const metered = f.category === AI_CATEGORIES.VENDOR_ACTION;
    assert.equal(isMeteredFeature(key), metered, key);
    // chiar și cu un preț forțat (o configurare greșită), ce nu e acțiune a furnizorului rămâne 0
    if (!metered) assert.equal(creditCostFor(key, {}, { [key]: 50 }), 0, key);
  }
  // Admin nu poate pune preț pe asistentul gratuit sau pe moderare
  const { errors } = sanitizeAiSettingsPatch({ featureCredits: { assistant_chat: 3, assistant_knowledge: 1, product_moderation: 2 } });
  assert.deepEqual(errors.sort(), ["featureCredits.assistant_chat:not_metered", "featureCredits.assistant_knowledge:not_metered", "featureCredits.product_moderation:not_metered"]);
});

test("rutele: asistentul gratuit nu e mapat pe o acțiune taxabilă; taxabile sunt doar rutele AI dedicate (nu formularele manuale)", () => {
  const map = new Map(AI_ROUTE_FEATURES);
  for (const p of AI_ASSISTANT_LIMITED_PATHS) assert.equal(isMeteredFeature(map.get(p)), false, p);
  const meteredPaths = AI_ROUTE_FEATURES.filter(([, f]) => isMeteredFeature(f)).map(([p]) => p);
  assert.ok(meteredPaths.length > 0);
  for (const p of meteredPaths) {
    assert.ok(p.startsWith("/api/ai/") || /^\/api\/vendor\/collections\/:id\/ai-suggest$/.test(p), `rută taxabilă neașteptată: ${p}`);
  }
  // formularul de produs, comenzile, mesageria: niciuna nu e rută taxabilă
  for (const manual of ["/api/vendor/products", "/api/vendor/orders", "/api/messages", "/api/vendor/settings"]) {
    assert.ok(!meteredPaths.some((p) => p.startsWith(manual)), manual);
  }
});

test("debitare pornită + sold 0: asistentul gratuit și operațiunile interne merg, fără să atingă portofelul", async () => {
  const wallet = emptyWallet();
  const m = createMeteredOperations({ wallet, settings: settingsWith(), isActive: () => true, logger: quiet });
  for (const feature of ["assistant_classify", "assistant_knowledge", "assistant_chat", "assistant_vendor_platform", "product_moderation", "product_publish_check", "message_moderation"]) {
    assert.deepEqual(await m.run({ vendorId: "v1", feature, operation: async () => "ok" }), { result: "ok", credits: { active: false, nested: false } }, feature);
    assert.deepEqual(await runMiddleware(m.middleware(feature)), { blocked: false }, feature);
  }
  // ruta copilotului e atribuită „assistant_classify”: chiar montat pe ea, middleware-ul nu taxează întrebările
  assert.deepEqual(await runMiddleware(m.middleware(new Map(AI_ROUTE_FEATURES).get("/api/assistant/copilot/ask"))), { blocked: false });
  assert.deepEqual(wallet.calls, []);
});

test("debitare pornită + sold 0: acțiunea AI taxabilă e refuzată ÎNAINTE de apelul AI; fără sesiune de furnizor nu se taxează", async () => {
  const wallet = emptyWallet();
  const m = createMeteredOperations({ wallet, settings: settingsWith(), isActive: () => true, logger: quiet });
  let aiCalled = false;
  await assert.rejects(
    m.run({ vendorId: "v1", feature: "product_analyze", operation: async () => { aiCalled = true; } }),
    (e) => e instanceof AiCreditsUnavailableError && e.status === 409 && /gratuite|credite/i.test(e.message)
  );
  assert.equal(aiCalled, false);
  const r = await runMiddleware(m.middleware("product_analyze"));
  assert.equal(r.blocked, true);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, "ai_credits_unavailable");
  // fără furnizor identificat (ex. Admin, cumpărător): nimic de taxat
  assert.deepEqual(await runMiddleware(m.middleware("product_analyze"), { vendorId: null }), { blocked: false });
});

test("control pe funcționalitate: prețul 0 din Admin lasă acțiunea gratuită, fără portofel; restul rămân taxabile", async () => {
  const wallet = emptyWallet();
  const m = createMeteredOperations({ wallet, settings: settingsWith({ price_calculator_turn: 0 }), isActive: () => true, logger: quiet });
  assert.equal((await m.run({ vendorId: "v1", feature: "price_calculator_turn", operation: async () => 7 })).result, 7);
  assert.deepEqual(await runMiddleware(m.middleware("price_calculator_turn")), { blocked: false });
  assert.deepEqual(wallet.calls, []);
  assert.equal((await runMiddleware(m.middleware("costing_analyze_image"))).blocked, true);
});

test("portofel indisponibil (bază căzută): acțiunea taxabilă NU rulează gratuit - 503 clar, fără apel AI", async () => {
  const broken = { reserve: async () => { throw new Error("db down"); }, commit: async () => ({}), release: async () => ({}) };
  const m = createMeteredOperations({ wallet: broken, settings: settingsWith(), isActive: () => true, logger: quiet });
  let aiCalled = false;
  await assert.rejects(
    m.run({ vendorId: "v1", feature: "product_analyze", operation: async () => { aiCalled = true; } }),
    (e) => e instanceof AiCreditsTemporarilyUnavailableError && e.status === 503 && /momentan/.test(e.message)
  );
  assert.equal(aiCalled, false);
  const r = await runMiddleware(m.middleware("product_analyze"));
  assert.deepEqual([r.blocked, r.status, r.body.error], [true, 503, "ai_credits_temporarily_unavailable"]);
});

/* portofel cu credite: înregistrează rezervările, debitările și restituirile */
function okWallet({ commitFails = 0 } = {}) {
  const calls = [];
  let n = 0;
  let failures = commitFails;
  return {
    calls,
    reserve: async (a) => (calls.push(["reserve", a.feature, a.credits, a.idempotencyKey]), { ok: true, reservationId: `r${++n}` }),
    commit: async ({ reservationId }) => {
      if (failures-- > 0) throw new Error("db blip");
      calls.push(["commit", reservationId]);
      return { charged: 1, available: 9 };
    },
    release: async ({ reservationId }) => (calls.push(["release", reservationId]), { ok: true }),
  };
}
const tick = () => new Promise((r) => setImmediate(r));

test("succes -> debitare o singură dată; eșec -> restituire; eroare scurtă la debitare -> reîncercare", async () => {
  const wallet = okWallet({ commitFails: 1 });
  const m = createMeteredOperations({ wallet, settings: settingsWith(), isActive: () => true, logger: quiet, retryDelaysMs: [0] });
  const ok = await m.run({ vendorId: "v1", feature: "product_analyze", idempotencyKey: "k1", operation: async () => "x" });
  assert.deepEqual([ok.result, ok.credits.active, ok.credits.cost], ["x", true, 2]);
  await assert.rejects(m.run({ vendorId: "v1", feature: "product_analyze", operation: async () => { throw new Error("AI down"); } }), /AI down/);
  assert.deepEqual(wallet.calls.map((c) => c[0]), ["reserve", "commit", "reserve", "release"]);
  assert.equal(wallet.calls[0][3], "v1:product_analyze:k1"); // aceeași cheie la reîncercare -> aceeași rezervare
  // debitarea care tot nu se poate scrie: rezultatul rămâne, rezervarea expiră nereconciliată (nedebitată)
  const down = okWallet({ commitFails: 5 });
  const m2 = createMeteredOperations({ wallet: down, settings: settingsWith(), isActive: () => true, logger: quiet, retryDelaysMs: [0] });
  const r = await m2.run({ vendorId: "v1", feature: "product_analyze", operation: async () => "y" });
  assert.deepEqual([r.result, r.credits.error], ["y", "commit_failed"]);
});

test("middleware: decizia = rezultatul handlerului (res.end), și dacă clientul a închis conexiunea", async () => {
  const run = async (status) => {
    const wallet = okWallet();
    const m = createMeteredOperations({ wallet, settings: settingsWith(), isActive: () => true, logger: quiet, retryDelaysMs: [0] });
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json() { return this; }, end() { return this; }, on() {} };
    await new Promise((resolve) => m.middleware("costing_analyze_image")({ aiVendorId: "v1", get: () => "" }, res, resolve));
    // clientul a închis pagina; handlerul termină totuși
    res.statusCode = status;
    res.end();
    res.end(); // a doua încheiere nu mai decontează nimic
    await tick();
    return wallet.calls.map((c) => c[0]);
  };
  assert.deepEqual(await run(200), ["reserve", "commit"]);
  assert.deepEqual(await run(502), ["reserve", "release"]);
});

test("meterAiRoute: oprit -> nicio citire; Admin nu plătește; furnizor neidentificabil -> 503, nu gratuit", async () => {
  let looked = 0;
  const meter = () => ({ middleware: () => (_req, _res, next) => next("metered") });
  const call = (mw, user) =>
    new Promise((resolve) => {
      const res = { status(c) { this.code = c; return this; }, json(b) { resolve({ status: this.code, body: b }); } };
      mw({ user }, res, (v) => resolve({ next: v ?? true }));
    });
  const off = meterAiRoute("product_analyze", { meter, isActive: () => false, resolveVendor: async () => (looked++, "v1") });
  assert.deepEqual(await call(off, { sub: "u1", role: "VENDOR" }), { next: true });
  assert.equal(looked, 0);
  const on = (resolveVendor) => meterAiRoute("product_analyze", { meter, isActive: () => true, resolveVendor });
  assert.deepEqual(await call(on(async (u) => (u.role === "VENDOR" ? "v1" : null)), { sub: "a1", role: "ADMIN" }), { next: true });
  assert.deepEqual(await call(on(async () => "v1"), { sub: "u1", role: "VENDOR" }), { next: "metered" });
  const failed = await call(on(async () => { throw new Error("db"); }), { sub: "u1", role: "VENDOR" });
  assert.equal(failed.status, 503);
});

// importul mecanismului sau un apel (nu definiția și nici comentariile)
const USES_METERING = /from\s+["'][^"']*aiMeteredOperation(\.js)?["']|createMeteredOperations\s*\(|(?<!function\s)beginMeteredOperation\s*\(/;
const code = (p) =>
  fs
    .readFileSync(p, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

test("debitarea e conectată DOAR prin aiCreditMetering.js și doar la cele 9 acțiuni taxabile", () => {
  const hits = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(m?js)$/.test(e.name) && !/\.test\.m?js$/.test(e.name) && !p.endsWith(path.join("ai", "aiMeteredOperation.js"))) {
        if (USES_METERING.test(code(p))) hits.push(path.relative(BACKEND, p));
      }
    }
  };
  walk(path.join(BACKEND, "src"));
  if (USES_METERING.test(code(path.join(BACKEND, "server.js")))) hits.push("server.js");
  // la conectarea aprobată a unei funcționalități, lista de aici se actualizează explicit
  assert.deepEqual(hits.map((h) => h.replace(/\\/g, "/")).sort(), ["src/ai/copilotRouter.js", "src/services/ai/aiCreditMetering.js"]);
  const routes = ["aiRoutes.js", "vendorCostProfitAiRoutes.js", "vendorAssistantCommandsRoutes.js", "vendorCollectionsRoutes.js"];
  const wired = routes.flatMap((f) => [...code(path.join(BACKEND, "src", "routes", f)).matchAll(/meterAiRoute\("([a-z_]+)"/g)].map((m) => m[1]));
  wired.push(...[...code(path.join(BACKEND, "src", "ai", "copilotRouter.js")).matchAll(/feature: "([a-z_]+)"/g)].map((m) => m[1]).filter(isMeteredFeature));
  const metered = Object.keys(AI_FEATURES).filter(isMeteredFeature).sort();
  assert.deepEqual([...new Set(wired)].sort(), metered);
  assert.equal(metered.length, 9);
});
