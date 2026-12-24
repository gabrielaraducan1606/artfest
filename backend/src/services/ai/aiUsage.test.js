// Credite AI - etapa de protecție, centralizare și monitorizare (docs/credite-ai-analiza.md).
// Fără niciun apel real către OpenAI: clienții sunt simulați.
//
// Rulare: node --test src/services/ai/aiUsage.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import express from "express";
import multer from "multer";

import {
  AI_CATEGORIES,
  AI_FEATURES,
  creditCostFor,
  creditPriceTable,
  isMeteredFeature,
  resolveAiCreditsMode,
  resolveAiUsageMonitorMode,
} from "../../config/aiFeatures.js";
import { aiFeatureMiddleware, aiResponsesCreate, currentAiContext, withAiFeature } from "./aiUsageContext.js";
import { createAiUsageMonitor, estimateCostMicroUsd, failureMayBeBilled } from "./aiUsageMonitor.js";
import { issueCreditConfirmation, verifyCreditConfirmation } from "./aiCreditConfirmation.js";
import {
  AI_ROUTE_FEATURES,
  createAiAbuseLimiters,
  mountAiRouteProtection,
  resolveAiAssistantLimits,
} from "../../middleware/aiRouteProtection.js";

// lib/openai.js creează clientul real la import: o cheie falsă, nefolosită (clientul testat e simulat)
process.env.OPENAI_API_KEY ||= "sk-test-not-used";
const { instrumentOpenAiClient } = await import("../../lib/openai.js");

const quiet = { warn() {}, info() {}, error() {} };
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function fakeClient({ fail } = {}) {
  const calls = [];
  const client = {
    calls,
    responses: {
      create(body, options) {
        calls.push({ body, options, ctx: currentAiContext() });
        if (fail) return Promise.reject(fail);
        return Promise.resolve({ output_text: "{}", usage: { input_tokens: 1000, output_tokens: 200 } });
      },
    },
    images: { edit: async () => ({ data: [], usage: { input_tokens: 10, output_tokens: 5 } }) },
    withOptions(opts) {
      const next = fakeClient({ fail });
      next.options = opts;
      return next;
    },
    models: { list: () => "neatins" },
  };
  return client;
}

/* ---------------- registrul ---------------- */

test("registru: asistentul gratuit, cumpărătorii și operațiunile interne NU consumă credite; doar acțiunile furnizorului", () => {
  for (const [key, f] of Object.entries(AI_FEATURES)) {
    assert.ok(Object.values(AI_CATEGORIES).includes(f.category), key);
    if (f.category === AI_CATEGORIES.VENDOR_ACTION) {
      assert.ok(creditCostFor(key) >= 1, key);
      assert.equal(isMeteredFeature(key), true, key);
    } else {
      assert.equal(creditCostFor(key, { imageCount: 50 }), 0, key);
      assert.equal(isMeteredFeature(key), false, key);
    }
  }
  for (const k of ["assistant_classify", "assistant_knowledge", "assistant_chat", "assistant_vendor_platform"]) {
    assert.equal(AI_FEATURES[k].category, AI_CATEGORIES.ASSISTANT_INFO);
  }
  for (const k of ["product_moderation", "product_publish_check", "message_moderation", "image_moderation", "feed_title", "support_escalation"]) {
    assert.equal(AI_FEATURES[k].category, AI_CATEGORIES.PLATFORM_INTERNAL);
  }
  assert.equal(creditCostFor("assistant_platform_action"), 1); // acțiune prin asistent = contorizată
  assert.equal(creditCostFor("product_analyze"), 2);
  assert.equal(creditCostFor("product_batch_group", { imageCount: 1 }), 1);
  assert.equal(creditCostFor("product_batch_group", { imageCount: 20 }), 5);
  assert.equal(creditCostFor("necunoscut"), 0);
  assert.ok(creditPriceTable().every((r) => r.credits === null || r.credits >= 1));
});

test("moduri: creditele sunt oprite implicit, „enforce” nu e disponibil (devine shadow); monitorul e „auto” implicit", () => {
  assert.equal(resolveAiCreditsMode({}), "off");
  assert.equal(resolveAiCreditsMode({ AI_CREDITS_MODE: "observe" }), "observe");
  assert.equal(resolveAiCreditsMode({ AI_CREDITS_MODE: "ENFORCE" }), "shadow");
  assert.equal(resolveAiUsageMonitorMode({}), "auto");
  assert.equal(resolveAiUsageMonitorMode({ AI_USAGE_MONITOR: "memory" }), "memory");
  assert.equal(resolveAiUsageMonitorMode({ AI_USAGE_MONITOR: "db" }), "db");
});

/* ---------------- contextul ---------------- */

test("context: funcționalitatea interioară o înlocuiește pe cea exterioară și păstrează cererea; funcționalitate necunoscută = eroare", async () => {
  const req = { user: { sub: "u1", role: "VENDOR" } };
  const client = fakeClient();
  await new Promise((resolve) => aiFeatureMiddleware("product_analyze")(req, {}, resolve));
  await withAiFeature("product_analyze", async () => {
    await aiResponsesCreate(client, "product_moderation", { model: "gpt-4.1" }, { timeout: 5 });
  });
  assert.equal(client.calls[0].ctx.feature, "product_moderation");
  assert.deepEqual(client.calls[0].options, { timeout: 5 });
  await aiResponsesCreate(client, "feed_title", { model: "gpt-4.1" });
  assert.equal(client.calls[1].options, undefined); // fără opțiuni => apel identic cu cel original
  assert.throws(() => withAiFeature("inventat", () => 1), /ai_feature_unknown/);
  assert.throws(() => aiFeatureMiddleware("inventat"), /ai_feature_unknown/);
});

/* ---------------- monitorul ---------------- */

test("monitor: tokeni reali, cost, credite „în umbră” doar pentru acțiuni reușite ale furnizorului, doar cu modul pornit", () => {
  const env = {};
  const m = createAiUsageMonitor({ env, logger: quiet });
  const ok = { response: { usage: { input_tokens: 1000, output_tokens: 500 } }, model: "gpt-4.1", durationMs: 10 };
  let e = m.record({ ...ok, feature: "product_analyze", actor: { role: "VENDOR", userId: "u1" } });
  assert.equal(e.costMicroUsd, 1000 * 2 + 500 * 8);
  assert.equal(e.shadowCredits, 0); // AI_CREDITS_MODE off
  env.AI_CREDITS_MODE = "shadow";
  e = m.record({ ...ok, feature: "product_analyze", actor: { role: "VENDOR", userId: "u1" } });
  assert.equal(e.shadowCredits, 2);
  assert.equal(m.record({ ...ok, feature: "assistant_knowledge", actor: { role: "VENDOR", userId: "u1" } }).shadowCredits, 0);
  assert.equal(m.record({ ...ok, feature: "product_moderation", actor: { role: "VENDOR", userId: "u1" } }).shadowCredits, 0);
  const failed = m.record({ feature: "product_analyze", model: "gpt-4.1", error: Object.assign(new Error("x"), { status: 500 }), actor: { role: "VENDOR", userId: "u1" } });
  assert.equal(failed.shadowCredits, 0);
  assert.equal(failed.mayBeBilled, true);
  assert.equal(m.record({ feature: "nu-exista", model: "gpt-4.1", response: {} }).feature, "unattributed");

  const snap = m.snapshot();
  assert.equal(snap.totalsByCategory.vendor_action.requests, 3);
  assert.equal(snap.totalsByCategory.vendor_action.failures, 1);
  assert.equal(snap.totalsByCategory.vendor_action.shadowCredits, 2);
  assert.equal(snap.unattributed, 1);
  assert.equal(snap.topSubjects[0].userId, "u1");
  assert.ok(!JSON.stringify(snap).includes("output_text")); // fără conținut
  env.AI_USAGE_MONITOR = "off";
  assert.equal(m.record({ ...ok, feature: "product_analyze" }), null);
});

test("monitor: costul modelelor, eroarea 4xx nefacturată, nu aruncă fără DB", async () => {
  assert.equal(estimateCostMicroUsd({ model: "gpt-4.1-mini", inputTokens: 1e6, outputTokens: 0 }), 400000);
  assert.equal(estimateCostMicroUsd({ model: "gpt-4.1-2025-04-14", inputTokens: 1e6 }), 2e6);
  assert.equal(estimateCostMicroUsd({ model: "model-nou", inputTokens: 1e6 }), 2e6); // conservator
  assert.equal(failureMayBeBilled({ status: 429 }), false);
  assert.equal(failureMayBeBilled({ name: "APIConnectionTimeoutError" }), true);

  const warnings = [];
  const m = createAiUsageMonitor({ env: { AI_USAGE_MONITOR: "db" }, db: null, logger: { warn: (...a) => warnings.push(a), info() {} } });
  assert.ok(m.record({ feature: "feed_title", model: "gpt-4.1", response: { usage: {} } }));
  m.record({ feature: "feed_title", model: "gpt-4.1", response: { usage: {} } });
  assert.deepEqual(await m.store.flush(), { written: 0, noDb: true }); // fără DB: nimic scris, nimic aruncat
  assert.equal(warnings.length, 0);
  assert.equal(m.snapshot().totalsByCategory.platform_internal.requests, 2); // memoria continuă
});

test("monitor: persistă în AiUsageStat (total + utilizator) cu O instrucțiune atomică, fără să atingă AiUsageDaily", async () => {
  const sql = [];
  const db = {
    $executeRawUnsafe: async (text, ...params) => sql.push({ text, params }),
    aiUsageDaily: new Proxy({}, { get: () => () => assert.fail("AiUsageDaily nu se folosește pentru monitorizare") }),
  };
  const m = createAiUsageMonitor({ env: {}, db: () => db, logger: quiet });
  const call = { feature: "product_analyze", model: "gpt-4.1", response: { usage: { input_tokens: 10, output_tokens: 1 } }, actor: { role: "VENDOR", userId: "u9" } };
  m.record(call);
  m.record(call); // aceeași cheie: se adună în tampon, nu dublează rândurile
  assert.equal(sql.length, 0); // nimic pe drumul apelului AI
  assert.deepEqual(await m.store.flush(), { written: 2 });
  assert.equal(sql.length, 1);
  assert.match(sql[0].text, /INSERT INTO "AiUsageStat"/);
  assert.ok(sql[0].text.includes(`ON CONFLICT ("day", "feature", "aiModel", "role", "subjectId") DO UPDATE SET "requests" = "AiUsageStat"."requests" + EXCLUDED."requests"`));
  // 2 rânduri x 14 coloane: [zi, feature, categorie, model, rol, subject, requests, failures, billable, in, out, cost, credite, durată]
  assert.equal(sql[0].params.length, 28);
  assert.deepEqual(sql[0].params.slice(1, 7), ["product_analyze", "vendor_action", "gpt-4.1", "VENDOR", "", 2]);
  assert.equal(sql[0].params[19], "u9");
  assert.equal(sql[0].params[11], 2 * (10 * 2 + 1 * 8)); // cost micro-USD adunat
  assert.deepEqual(await m.store.flush(), { written: 0 }); // tampon gol: nicio interogare (Neon poate dormi)
  assert.equal(sql.length, 1);
});

/* ---------------- clientul instrumentat ---------------- */

test("client instrumentat: același rezultat, aceeași eroare, aceleași opțiuni; înregistrează funcționalitatea din context", async () => {
  const records = [];
  const monitor = { record: (e) => records.push(e) };
  const raw = fakeClient();
  const client = instrumentOpenAiClient(raw, { monitor });
  const result = await withAiFeature("product_analyze", () =>
    client.responses.create({ model: "gpt-4.1", input: [{ role: "user", content: [{ type: "input_image" }, { type: "input_image" }] }] }, { maxRetries: 0 })
  );
  assert.equal(result.output_text, "{}");
  assert.deepEqual(raw.calls[0].options, { maxRetries: 0 });
  await new Promise((r) => setImmediate(r));
  assert.equal(records[0].feature, "product_analyze");
  assert.equal(records[0].input.imageCount, 2);

  await client.responses.create({ model: "gpt-4.1-mini" }); // fără context
  await new Promise((r) => setImmediate(r));
  assert.equal(records[1].feature, "unattributed");

  const boom = Object.assign(new Error("timeout"), { status: 504 });
  const failing = instrumentOpenAiClient(fakeClient({ fail: boom }), { monitor });
  await assert.rejects(() => withAiFeature("feed_title", () => failing.responses.create({ model: "gpt-4.1" })), (e) => e === boom);
  await new Promise((r) => setImmediate(r));
  assert.equal(records[2].error, boom);

  const opt = client.withOptions({ maxRetries: 0 });
  assert.deepEqual(opt.options, { maxRetries: 0 });
  await withAiFeature("product_moderation", () => opt.responses.create({ model: "gpt-4.1" }));
  await client.images.edit({ model: "gpt-image-1", image: ["a", "b"] });
  await new Promise((r) => setImmediate(r));
  assert.equal(records[3].feature, "product_moderation"); // withOptions rămâne instrumentat
  assert.equal(records[4].input.imageCount, 2);
  assert.equal(client.models.list(), "neatins");
  assert.equal(instrumentOpenAiClient(client, { monitor }), client); // fără dublă instrumentare
});

/* ---------------- confirmarea costului ---------------- */

test("confirmare: jeton semnat de server, legat de utilizator, acțiune, mesaj și cost; nu poate fi falsificat sau refolosit", () => {
  const env = { JWT_SECRET: "s3cret" };
  const now = 1_000_000;
  const q = issueCreditConfirmation({ userId: "u1", feature: "assistant_platform_action", message: "Schimbă prețul la 50 lei", env, now });
  assert.equal(q.credits, 1);
  const base = { token: q.token, userId: "u1", feature: "assistant_platform_action", env, now };
  assert.deepEqual(verifyCreditConfirmation({ ...base, message: "  schimbă PREȚUL la 50 lei " }), { ok: true, credits: 1 });
  assert.equal(verifyCreditConfirmation({ ...base, message: "Schimbă prețul la 5 lei" }).reason, "mismatch");
  assert.equal(verifyCreditConfirmation({ ...base, userId: "u2", message: "Schimbă prețul la 50 lei" }).reason, "mismatch");
  assert.equal(verifyCreditConfirmation({ ...base, message: "Schimbă prețul la 50 lei", now: now + 11 * 60 * 1000 }).reason, "expired");
  assert.equal(verifyCreditConfirmation({ ...base, message: "Schimbă prețul la 50 lei", env: { JWT_SECRET: "alt" } }).reason, "invalid");
  const [payload, sig] = q.token.split(".");
  const forged = Buffer.from(Buffer.from(payload, "base64url").toString().replace(".1.", ".0.")).toString("base64url");
  assert.equal(verifyCreditConfirmation({ ...base, token: `${forged}.${sig}`, message: "Schimbă prețul la 50 lei" }).reason, "invalid");
  assert.equal(verifyCreditConfirmation({ ...base, token: "true", message: "x" }).ok, false);
  assert.equal(verifyCreditConfirmation({ ...base, token: undefined, message: "x" }).reason, "missing");
  assert.throws(() => issueCreditConfirmation({ userId: "u1", feature: "assistant_knowledge", message: "x", env }), /not_metered/);
});

/* ---------------- rute: atribuire + limite ---------------- */

async function withApp(setup, fn) {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  setup(app);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("rute: funcționalitatea ajunge în handler (și după multer); ruta cea mai specifică câștigă; asistentul are limite în modul observe implicit", async () => {
  const seen = [];
  const upload = multer({ storage: multer.memoryStorage() });
  const config = { value: null };
  await withApp(
    (app) => {
      config.value = mountAiRouteProtection(app, { env: {}, logger: quiet });
      app.post("/api/assistant/products/search-by-image", upload.single("image"), async (_req, res) => {
        await new Promise((r) => setTimeout(r, 5));
        seen.push(currentAiContext()?.feature);
        res.json({ ok: true });
      });
      app.post("/api/assistant/products/search", (_req, res) => { seen.push(currentAiContext()?.feature); res.json({ ok: true }); });
      app.post("/api/vendor/collections/:id/ai-suggest", (_req, res) => { seen.push(currentAiContext()?.feature); res.json({ ok: true }); });
      app.post("/api/assistant/chat", (_req, res) => res.json({ ok: true }));
    },
    async (base) => {
      const form = new FormData();
      form.append("image", new Blob([Buffer.from("x")], { type: "image/png" }), "a.png");
      assert.equal((await fetch(`${base}/api/assistant/products/search-by-image`, { method: "POST", body: form })).status, 200);
      await fetch(`${base}/api/assistant/products/search`, { method: "POST" });
      await fetch(`${base}/api/vendor/collections/abc/ai-suggest`, { method: "POST" });
      // observe: peste limită nu se blochează nimic
      for (let i = 0; i < 45; i++) assert.equal((await fetch(`${base}/api/assistant/chat`, { method: "POST" })).status, 200);
    }
  );
  assert.deepEqual(seen, ["buyer_image_search", "buyer_product_search", "vendor_collections_ai"]);
  assert.equal(config.value.mode, "observe");
  for (const [, feature] of AI_ROUTE_FEATURES) assert.ok(AI_FEATURES[feature], feature);
});

test("limite: enforce blochează după prag doar POST, cu mesaj clar; valorile se configurează din mediu", async () => {
  assert.deepEqual(resolveAiAssistantLimits({}).assistant, { burst: 40, daily: 300 });
  assert.equal(resolveAiAssistantLimits({ RATE_AI_ASSISTANT_10MIN_MAX: "3" }).assistant.burst, 3);
  const limiters = createAiAbuseLimiters({ env: { AI_ASSISTANT_LIMIT_MODE: "enforce", RATE_AI_ASSISTANT_10MIN_MAX: "2" }, logger: quiet });
  await withApp(
    (app) => {
      app.use("/api/assistant/chat", ...limiters.assistant);
      app.all("/api/assistant/chat", (_req, res) => res.json({ ok: true }));
    },
    async (base) => {
      const post = () => fetch(`${base}/api/assistant/chat`, { method: "POST" });
      assert.equal((await post()).status, 200);
      assert.equal((await post()).status, 200);
      const blocked = await post();
      assert.equal(blocked.status, 429);
      assert.equal((await blocked.json()).error, "ai_rate_limited");
      assert.equal((await fetch(`${base}/api/assistant/chat`)).status, 200); // GET nu pornește AI
    }
  );
});

/* ---------------- acoperire: niciun apel AI nou fără funcționalitate ---------------- */

test("acoperire: fiecare fișier cu apeluri AI e atribuit (rută cu funcționalitate sau aiResponsesCreate)", () => {
  // fișiere ale căror apeluri sunt atribuite de AI_ROUTE_FEATURES (middleware pe rută)
  const routeAttributed = new Set([
    "routes/aiRoutes.js",
    "routes/vendorCostProfitAiRoutes.js",
    "routes/vendorAssistantCommandsRoutes.js",
    "routes/assistantRoutes/assistant/assistantChatRoutes.js",
    "routes/assistantRoutes/assistant/assistantVendorPlatformRoutes.js",
    "routes/assistantRoutes/assistant/assitantRoutes.service.js",
    "routes/vendorCollectionsRoutes.js",
    "routes/influencerCollectionRoutes.js",
    "routes/customerRequestsRoutes.js",
    "routes/adminHomepageFeatureRoutes.js",
    "services/aiProductAnalyser.js", // folosit doar de /api/ai/product-analyze
    "services/ai/productImageEditor.js", // folosit doar de /api/ai/product-image-edit (atribuită product_image_enhance)
  ]);
  const files = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith(".js") && !ent.name.includes(".test.")) files.push(p);
    }
  };
  walk(SRC);
  const unattributed = [];
  for (const file of files) {
    const rel = path.relative(SRC, file).split(path.sep).join("/");
    const text = fs.readFileSync(file, "utf8");
    const direct = /\.responses\s*\.create\(|\.images\s*\.(edit|generate)\(|\.chat\s*\.completions\s*\.create\(/.test(text);
    if (!direct || rel === "services/ai/aiUsageContext.js") continue;
    // un apel direct e permis doar în fișierele atribuite pe rută; serviciile folosesc aiResponsesCreate
    if (!routeAttributed.has(rel)) unattributed.push(rel);
  }
  assert.deepEqual(unattributed, []);
});
