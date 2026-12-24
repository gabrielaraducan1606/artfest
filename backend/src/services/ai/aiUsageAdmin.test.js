// Credite AI - monitorizare persistentă, raport Admin, configurare din Admin, alerte de cost,
// separarea asistentului gratuit (docs/credite-ai-analiza.md §11-12).
// Fără niciun apel real către OpenAI și fără bază de date reală (clienți simulați).
//
// Rulare: node --test src/services/ai/aiUsageAdmin.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";

import { creditCostFor } from "../../config/aiFeatures.js";
import {
  createAiSettingsStore,
  defaultAiSettings,
  effectiveAiSettings,
  isAiFeatureEnabled,
  sanitizeAiSettingsPatch,
} from "./aiSettings.js";
import { createAiUsageStore } from "./aiUsageStore.js";
import { createAiUsageMonitor } from "./aiUsageMonitor.js";
import {
  buildAiUsageReport,
  createAiCostAlerts,
  dayRange,
  evaluateCostAlerts,
  resolveReportRange,
} from "./aiUsageReport.js";
import { classifyFreeAssistantRequest, guardFreeAssistantRequest, isFreeAssistantGuardEnforced } from "./freeAssistantGuard.js";
import { issueCreditConfirmation, verifyCreditConfirmation } from "./aiCreditConfirmation.js";
import { mountAiRouteProtection } from "../../middleware/aiRouteProtection.js";
import { createAdminAiUsageRouter } from "../../routes/adminAiUsageRoutes.js";

const quiet = { warn() {}, info() {}, error() {} };
const missingTable = () => Object.assign(new Error('relation "AiUsageStat" does not exist'), { code: "42P01" });

function fakeSettings(overrides = {}) {
  const box = { overrides };
  return {
    box,
    get: () => effectiveAiSettings(box.overrides, {}),
    status: () => ({ available: false, revision: 0 }),
    refresh: async () => {},
    history: async () => [],
    save: async () => ({ ok: false, error: "table_missing" }),
  };
}

async function withApp(setup, run) {
  const app = express();
  app.use(express.json());
  setup(app);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

/* ---------------- configurarea din Admin ---------------- */

test("configurare: valorile de bază sunt cele decise (20/100/300, prețuri, totul pornit, limite din mediu)", () => {
  const d = defaultAiSettings({});
  assert.deepEqual(d.planMonthlyCredits, { basic: 20, pro: 100, business: 300 });
  assert.equal(d.featureCredits.product_analyze, 2);
  assert.equal(d.featureCredits.product_batch_group, 1); // 1 credit la fiecare 4 fotografii
  assert.ok(Object.values(d.featureEnabled).every((v) => v === true));
  assert.equal(d.featureEnabled.product_moderation, undefined); // operațiunile interne nu se pot opri
  assert.equal(d.limits.mode, "observe");
  assert.deepEqual(d.limits.assistant, { burst: 40, daily: 300 });
  assert.equal(defaultAiSettings({ RATE_AI_SEARCH_DAILY_MAX: "9" }).limits.search.daily, 9);
});

test("configurare: validarea respinge chei necunoscute, valori în afara limitelor, oprirea operațiunilor interne", () => {
  const ok = sanitizeAiSettingsPatch({
    planMonthlyCredits: { pro: 120 },
    featureCredits: { product_analyze: 3 },
    featureEnabled: { buyer_image_search: false },
    limits: { mode: "enforce", assistant: { burst: 50 } },
    costAlerts: { dailyUsd: "7.5" },
  });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.value.costAlerts.dailyUsd, 7.5);
  const bad = sanitizeAiSettingsPatch({
    planMonthlyCredits: { gold: 5, basic: -1 },
    featureCredits: { assistant_chat: 1, product_analyze: 1.5 },
    featureEnabled: { product_moderation: false, buyer_image_search: "nu" },
    limits: { mode: "blocheaza", search: { daily: 0 } },
    hacker: true,
  });
  assert.deepEqual(bad.errors.sort(), [
    "featureCredits.assistant_chat:not_metered",
    "featureCredits.product_analyze:invalid",
    "featureEnabled.buyer_image_search:invalid",
    "featureEnabled.product_moderation:not_toggleable",
    "limits.mode:invalid",
    "limits.search.daily:invalid",
    "planMonthlyCredits.basic:invalid",
    "planMonthlyCredits.gold:unknown",
    "unknown:hacker",
  ]);
  // o revizie veche cu chei dispărute nu strică nimic: se ignoră la citire
  const eff = effectiveAiSettings({ featureCredits: { feature_sters: 9, product_analyze: 4 } }, {});
  assert.equal(eff.featureCredits.product_analyze, 4);
  assert.equal(eff.featureCredits.feature_sters, undefined);
});

test("configurare: prețurile din Admin schimbă creditele (inclusiv gruparea pe fotografii) și invalidează confirmările vechi", () => {
  assert.equal(creditCostFor("product_analyze", {}, { product_analyze: 3 }), 3);
  assert.equal(creditCostFor("product_batch_group", { imageCount: 9 }), 3);
  assert.equal(creditCostFor("product_batch_group", { imageCount: 9 }, { product_batch_group: 2 }), 6);
  assert.equal(creditCostFor("assistant_chat", {}, { assistant_chat: 5 }), 0); // gratuit rămâne gratuit
  const env = { JWT_SECRET: "test-secret" };
  const quote = issueCreditConfirmation({ userId: "u1", feature: "assistant_platform_action", message: "x", env, prices: {} });
  assert.equal(quote.credits, 1);
  assert.equal(verifyCreditConfirmation({ token: quote.token, userId: "u1", feature: "assistant_platform_action", message: "x", env, prices: {} }).ok, true);
  assert.equal(
    verifyCreditConfirmation({ token: quote.token, userId: "u1", feature: "assistant_platform_action", message: "x", env, prices: { assistant_platform_action: 2 } }).reason,
    "price_changed"
  );
});

test("configurare: fără tabel = valori implicite; salvare cu revizie, conflict detectat, citire sincronă din cache", async () => {
  const rows = [];
  let missing = true;
  const db = {
    async $queryRawUnsafe(sql, ...params) {
      if (missing) throw missingTable();
      if (sql.startsWith("INSERT")) {
        const max = rows.length ? rows[rows.length - 1].id : 0;
        if (max !== params[3]) return [];
        const row = { id: max + 1, config: JSON.parse(params[0]), createdAt: new Date(), createdByUserId: params[1], note: params[2] };
        rows.push(row);
        return [{ id: row.id }];
      }
      return [...rows].reverse().slice(0, sql.includes("LIMIT 1") ? 1 : Number(params[0]) || 20);
    },
  };
  let t = 1_000_000;
  const store = createAiSettingsStore({ db, env: {}, now: () => t, logger: quiet });
  assert.equal(store.get().planMonthlyCredits.pro, 100); // sincron, valori implicite
  await store.refresh();
  assert.equal(store.status().error, "table_missing");
  assert.equal((await store.save({ patch: { planMonthlyCredits: { pro: 110 } }, baseRevision: 0 })).error, "table_missing");

  missing = false;
  assert.equal((await store.save({ patch: { planMonthlyCredits: { pro: -5 } }, baseRevision: 0 })).error, "invalid");
  const saved = await store.save({ patch: { planMonthlyCredits: { pro: 110 } }, baseRevision: 0, userId: "admin1", note: "test" });
  assert.equal(saved.ok, true);
  assert.equal(saved.revision, 1);
  assert.equal(store.get().planMonthlyCredits.pro, 110);
  assert.equal(store.get().planMonthlyCredits.basic, 20);
  // altă instanță / alt Admin cu revizia veche: conflict, nu suprascrie
  assert.equal((await store.save({ patch: { planMonthlyCredits: { basic: 25 } }, baseRevision: 0 })).error, "conflict");
  // modificările se adună peste revizia anterioară
  await store.save({ patch: { featureEnabled: { buyer_image_search: false } }, baseRevision: 1 });
  assert.equal(store.get().planMonthlyCredits.pro, 110);
  assert.equal(isAiFeatureEnabled("buyer_image_search", store.get()), false);
  assert.equal(isAiFeatureEnabled("product_moderation", store.get()), true);
  assert.equal((await store.history()).length, 2);
});

/* ---------------- stocarea persistentă ---------------- */

const row = (over = {}) => ({ day: "2026-12-10", feature: "product_analyze", category: "vendor_action", model: "gpt-4.1", role: "VENDOR", subjectId: "", requests: 1, costMicroUsd: 10, ...over });

test("stocare: la eroare rândurile revin în tampon cu pauză crescătoare; fără tabel persistența se oprește singură", async () => {
  let t = 0;
  let mode = "fail";
  const calls = [];
  const db = {
    async $executeRawUnsafe(sql, ...params) {
      calls.push(params);
      if (mode === "fail") throw new Error("connection reset");
      if (mode === "missing") throw missingTable();
    },
  };
  const warnings = [];
  const store = createAiUsageStore({ db, logger: { warn: (...a) => warnings.push(a) }, now: () => t, flushMs: 1000 });
  store.add([row()]);
  await store.flush();
  assert.equal(store.status().pendingRows, 1); // păstrat
  assert.equal(store.status().consecutiveFailures, 1);
  assert.deepEqual(await store.flush(), { written: 0, waiting: true }); // pauză: nu insistă pe Neon
  t += 3000;
  mode = "ok";
  store.add([row()]);
  assert.deepEqual(await store.flush(), { written: 1 });
  assert.equal(calls.at(-1)[6], 2); // cele două evenimente, o singură linie
  assert.equal(warnings.length, 1);

  mode = "missing";
  store.add([row()]);
  await store.flush();
  assert.equal(store.status().available, false);
  store.add([row()]); // ignorat până la reverificare (10 min)
  assert.equal(store.status().pendingRows, 0);
  t += 11 * 60_000;
  store.add([row()]);
  assert.equal(store.status().pendingRows, 1);
});

test("stocare: tamponul e plafonat (memoria Render) și blocurile au cel mult 100 de rânduri", async () => {
  const sizes = [];
  const db = { $executeRawUnsafe: async (sql, ...params) => sizes.push(params.length / 14) };
  const store = createAiUsageStore({ db, logger: quiet, maxKeys: 250 });
  for (let i = 0; i < 300; i++) store.add([row({ subjectId: `u${i}` })]);
  assert.equal(store.status().pendingRows, 250);
  assert.equal(store.status().droppedEvents, 50);
  await store.flushOnShutdown(1000);
  assert.deepEqual(sizes, [100, 100, 50]);
});

/* ---------------- raportul ---------------- */

test("raport: indicatori azi / 7 zile / lună, serie zilnică completă, grupări, filtre, evenimente de protecție", () => {
  const now = new Date("2026-12-10T10:00:00Z");
  const rows = [
    row({ day: "2026-12-10", costMicroUsd: 1_000_000, inputTokens: 100, outputTokens: 50 }),
    row({ day: "2026-12-09", feature: "assistant_chat", category: "assistant_info", model: "gpt-4.1-mini", role: "USER", costMicroUsd: 500_000, failures: 1, billableFailures: 1 }),
    row({ day: "2026-12-02", feature: "product_moderation", category: "platform_internal", costMicroUsd: 250_000 }),
    row({ day: "2026-11-30", costMicroUsd: 9_000_000 }), // luna trecută: nu intră în „lună”
    row({ day: "2026-12-10", feature: "limit:ai_assistant_10min:observe", category: "limit", model: "", role: "GUEST", requests: 3, costMicroUsd: 0 }),
    row({ day: "2026-12-10", feature: "guard:vendor_platform:generation", category: "guard", model: "", requests: 2, costMicroUsd: 0 }),
  ];
  const range = resolveReportRange({ days: "7" }, now);
  assert.deepEqual(range, { from: "2026-12-04", to: "2026-12-10", today: "2026-12-10" });
  const r = buildAiUsageReport({ rows, kpiRows: rows, range, now });
  assert.equal(r.estimatedOnly, true);
  assert.equal(r.kpis.today.costUsd, 1);
  assert.equal(r.kpis.last7.costUsd, 1.5);
  assert.equal(r.kpis.month.costUsd, 1.75);
  assert.equal(r.series.length, 7);
  assert.equal(r.series.find((d) => d.day === "2026-12-05").requests, 0);
  assert.equal(r.totals.costUsd, 1.5);
  assert.equal(r.totals.failures, 1);
  assert.equal(r.totals.limitHits, 3);
  assert.equal(r.totals.guardHits, 2);
  assert.deepEqual(r.limitHits, [{ name: "ai_assistant_10min", mode: "observe", count: 3 }]);
  assert.deepEqual(r.byModel.map((m) => m.model), ["gpt-4.1", "gpt-4.1-mini"]);
  assert.equal(r.byFeature[0].label, "Analiză produs din fotografii");
  assert.equal(r.byCategory.find((c) => c.category === "assistant_info").costUsd, 0.5);
  const filtered = buildAiUsageReport({ rows, kpiRows: rows, range, now, filters: { category: "assistant_info" } });
  assert.equal(filtered.totals.requests, 1);
  assert.equal(filtered.kpis.month.costUsd, 1.75); // indicatorii fixi nu depind de filtre
  assert.equal(dayRange("2025-01-01", "2026-12-31").length, 367); // plafonat
  assert.equal(resolveReportRange({ from: "2020-01-01", to: "2026-12-10" }, now).from, "2025-12-10");
});

test("alerte: pragurile zilnic / lunar, un singur avertisment pe perioadă, fără interogări când nu e activitate", async () => {
  assert.deepEqual(evaluateCostAlerts({ todayUsd: 2, monthUsd: 5, thresholds: { dailyUsd: 0, monthlyUsd: 5 } }), [{ type: "monthly", thresholdUsd: 5, actualUsd: 5 }]);
  const monitor = createAiUsageMonitor({ env: { AI_USAGE_MONITOR: "memory" }, logger: quiet, settings: fakeSettings() });
  const warnings = [];
  const alerts = createAiCostAlerts({ monitor, settings: fakeSettings({ costAlerts: { dailyUsd: 1 } }), logger: { warn: (...a) => warnings.push(a) } });
  await alerts.check();
  assert.equal(alerts.status().lastCheckAt, null); // fără activitate: nicio verificare
  monitor.record({ feature: "product_analyze", model: "gpt-4.1", response: { usage: { input_tokens: 600_000 } }, actor: { role: "VENDOR", userId: "u1" } });
  await alerts.check();
  assert.equal(alerts.status().active[0].type, "daily");
  monitor.record({ feature: "product_analyze", model: "gpt-4.1", response: { usage: { input_tokens: 10 } } });
  await alerts.check();
  assert.equal(warnings.length, 1);
});

/* ---------------- protecția rutelor din configurarea Admin ---------------- */

test("rute: funcționalitate oprită din Admin = 503 înainte de handler; ruta mai specifică nu e afectată; limitele se schimbă fără repornire", async () => {
  const settings = fakeSettings({ featureEnabled: { buyer_product_search: false }, limits: { mode: "enforce", assistant: { burst: 2 } } });
  const events = [];
  const monitor = { recordEvent: (e) => events.push(e) };
  const hits = [];
  await withApp(
    (app) => {
      mountAiRouteProtection(app, { env: {}, logger: quiet, settings, monitor });
      app.post("/api/assistant/products", (_req, res) => { hits.push("text"); res.json({ ok: true }); });
      app.get("/api/assistant/products", (_req, res) => res.json({ ok: true }));
      app.post("/api/assistant/products/search-by-image", (_req, res) => { hits.push("image"); res.json({ ok: true }); });
      app.post("/api/assistant/chat", (_req, res) => res.json({ ok: true }));
    },
    async (base) => {
      const off = await fetch(`${base}/api/assistant/products`, { method: "POST" });
      assert.equal(off.status, 503);
      assert.equal((await off.json()).error, "ai_feature_disabled");
      assert.equal((await fetch(`${base}/api/assistant/products`)).status, 200); // citirea nu pornește AI
      assert.equal((await fetch(`${base}/api/assistant/products/search-by-image`, { method: "POST" })).status, 200);
      settings.box.overrides = {}; // repornită din Admin
      assert.equal((await fetch(`${base}/api/assistant/products`, { method: "POST" })).status, 200);

      const chat = () => fetch(`${base}/api/assistant/chat`, { method: "POST" });
      settings.box.overrides = { limits: { mode: "enforce", assistant: { burst: 2 } } };
      assert.equal((await chat()).status, 200);
      assert.equal((await chat()).status, 200);
      assert.equal((await chat()).status, 429);
      settings.box.overrides = { limits: { mode: "enforce", assistant: { burst: 10 } } }; // prag mărit din Admin
      assert.equal((await chat()).status, 200);
    }
  );
  assert.deepEqual(hits, ["image", "text"]);
  assert.deepEqual(events.map((e) => [e.kind, e.name]), [["limit", "ai_assistant_10min:enforce"]]);
});

/* ---------------- asistentul gratuit ---------------- */

test("asistent gratuit: întrebările rămân gratuite; generarea / analiza sunt recunoscute pe server și doar numărate până la lansare", () => {
  for (const q of [
    "Cum scriu o descriere bună pentru un produs?",
    "Ce trebuie să conțină titlul unui produs?",
    "Unde găsesc comenzile mele?",
    "cum funcționează creditele AI?",
    "Vreau să adaug un produs nou",
  ]) assert.equal(classifyFreeAssistantRequest(q).kind, "info", q);
  for (const q of [
    "Scrie-mi o descriere pentru lumânarea din soia",
    "generează 5 titluri pentru cerceii mei",
    "Poți să-mi scrii o postare de Instagram?",
    "rescrie textul ăsta mai frumos",
  ]) assert.equal(classifyFreeAssistantRequest(q).kind, "generation", q);
  assert.equal(classifyFreeAssistantRequest("analizează poza produsului meu").kind, "analysis");

  assert.equal(isFreeAssistantGuardEnforced({ AI_CREDITS_MODE: "enforce" }), false); // nu se poate porni încă
  const events = [];
  const monitor = { recordEvent: (e) => events.push(e) };
  const req = { user: { sub: "v1", role: "VENDOR" } };
  assert.equal(guardFreeAssistantRequest({ req, message: "Scrie-mi o descriere", surface: "vendor_platform", monitor, env: { AI_CREDITS_MODE: "enforce" } }), null);
  assert.equal(guardFreeAssistantRequest({ req, message: "Cum adaug un produs?", surface: "vendor_platform", monitor }), null);
  assert.deepEqual(events, [{ kind: "guard", name: "vendor_platform:generation", role: "VENDOR", userId: "v1" }]);
});

/* ---------------- rutele Admin ---------------- */

test("Admin: raport din memorie când tabelul lipsește, setări validate, valori estimate marcate", async () => {
  const monitor = createAiUsageMonitor({ env: {}, logger: quiet, settings: fakeSettings() });
  monitor.store.queryAggregateRows = async () => { throw missingTable(); };
  monitor.record({ feature: "product_analyze", model: "gpt-4.1", response: { usage: { input_tokens: 1000, output_tokens: 100 } }, actor: { role: "VENDOR", userId: "v1" } });
  monitor.record({ feature: "buyer_product_search", model: "gpt-4.1-mini", response: { usage: { input_tokens: 1000 } }, actor: { role: "USER", userId: "c1" } });
  const settings = fakeSettings();
  const db = {
    vendor: { findMany: async () => [{ userId: "v1", displayName: "Atelierul Test" }] },
    user: { findMany: async () => [{ id: "c1", email: "c@test.ro" }] },
  };
  const router = createAdminAiUsageRouter({ db, monitor, settings, costAlerts: null, env: {}, auth: [(_req, _res, next) => next()] });
  await withApp(
    (app) => app.use("/api/admin/ai-usage", router),
    async (base) => {
      const status = await (await fetch(`${base}/api/admin/ai-usage`)).json();
      assert.equal(status.estimatedOnly, true);
      assert.equal(status.creditsDebiting, false);
      assert.equal(status.features.find((f) => f.feature === "product_moderation").toggleable, false);

      const report = await (await fetch(`${base}/api/admin/ai-usage/report?days=7`)).json();
      assert.equal(report.source, "memory");
      assert.equal(report.dbError, "table_missing");
      assert.equal(report.totals.requests, 2);
      assert.equal(report.vendors[0].name, "Atelierul Test");
      assert.equal(report.buyers[0].name, "c@test.ro");
      const onlyBuyers = await (await fetch(`${base}/api/admin/ai-usage/report?days=7&role=USER`)).json();
      assert.equal(onlyBuyers.totals.requests, 1);
      assert.deepEqual(onlyBuyers.vendors, []);

      const s = await (await fetch(`${base}/api/admin/ai-usage/settings`)).json();
      assert.equal(s.defaults.planMonthlyCredits.business, 300);
      const put = await fetch(`${base}/api/admin/ai-usage/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ patch: { planMonthlyCredits: { pro: 120 } }, baseRevision: 0 }),
      });
      assert.equal(put.status, 503); // migrația neaplicată: mesaj clar, nimic salvat
      assert.match((await put.json()).message, /migrației/);
    }
  );
});

test("Admin: deficitul de credite și istoricul compensărilor; fără tabel, răspuns clar (nu eroare)", async () => {
  const monitor = createAiUsageMonitor({ env: {}, logger: quiet, settings: fakeSettings() });
  const settings = fakeSettings();
  const db = { vendor: { findMany: async () => [{ id: "v1", displayName: "Ceramică Ana" }] } };
  const okWallet = {
    adminDeficits: async () => ({ totals: { vendors: 1, credits: 3 }, vendors: [{ vendorId: "v1", deficit: 3, available: 0 }] }),
    adminHistory: async ({ kinds }) => [{ id: "1", vendorId: "v1", kind: kinds[0], credits: 3, deficitAfter: 0 }],
  };
  const missingWallet = { adminDeficits: async () => { throw missingTable(); }, adminHistory: async () => [] };
  for (const [wallet, check] of [
    [okWallet, (b) => {
      assert.equal(b.available, true);
      assert.equal(b.debitActive, false);
      assert.equal(b.deficits.vendors[0].name, "Ceramică Ana");
      assert.equal(b.history[0].kind, "compensation");
      assert.equal(b.limits.maxDeficitCredits, 10);
    }],
    [missingWallet, (b) => {
      assert.equal(b.available, false);
      assert.equal(b.reason, "table_missing");
      assert.deepEqual(b.deficits.vendors, []);
    }],
  ]) {
    const router = createAdminAiUsageRouter({ db, monitor, settings, costAlerts: null, env: {}, wallet, auth: [(_req, _res, next) => next()] });
    await withApp(
      (app) => app.use("/api/admin/ai-usage", router),
      async (base) => {
        const res = await fetch(`${base}/api/admin/ai-usage/credits?kinds=compensation`);
        assert.equal(res.status, 200);
        check(await res.json());
      }
    );
  }
});

test("Admin: bonus cu motiv obligatoriu, pachete, portofelul furnizorului; furnizorul vede doar soldul (minimum 0)", async () => {
  const { createVendorAiCreditsRouter } = await import("../../routes/vendorAiCreditsRoutes.js");
  const monitor = createAiUsageMonitor({ env: {}, logger: quiet, settings: fakeSettings() });
  const settings = fakeSettings();
  const bonusCalls = [];
  const wallet = {
    HISTORY_KINDS: ["bonus", "deficit"],
    grantBonus: async (a) => (bonusCalls.push(a), { ok: true, granted: a.credits }),
    adminWallet: async () => ({ exists: true, monthly: 0, bonus: 5, purchased: 0, deficit: 3, available: 5 }),
    adminHistory: async () => [{ id: "1", vendorId: "v1", kind: "bonus", credits: 5, note: "eroare la încărcare" }],
    vendorView: async () => ({ available: 5, monthly: 0, bonus: 5, purchased: 0, monthlyAllowance: 20, planCode: "basic", period: "2026-12", nextGrantAt: "2026-12-31T22:00:00.000Z" }),
    vendorHistory: async () => [{ id: "usage:r1", kind: "usage", credits: 2, feature: "product_analyze", at: null }],
    quote: async () => ({ availableNow: 5, deficit: 3 }),
  };
  const packList = [{ id: "p1", name: "Pachet 50", credits: 50, priceCents: 4900, currency: "RON", sortOrder: 1, isActive: true }];
  const packs = {
    list: async ({ activeOnly } = {}) => (activeOnly ? packList : [...packList, { id: "p2", isActive: false }]),
    create: async (b) => (b.name ? { ok: true, pack: { id: "p3", ...b, isActive: false } } : { ok: false, errors: ["name"] }),
    update: async (id) => (id === "p1" ? { ok: true, pack: packList[0] } : { ok: false, errors: ["not_found"] }),
  };
  const db = { vendor: { findUnique: async ({ where }) => (where.id === "v1" || where.userId === "u1" ? { id: "v1" } : null), findMany: async () => [{ id: "v1", displayName: "Ceramică Ana" }] } };
  const admin = createAdminAiUsageRouter({ db, monitor, settings, costAlerts: null, env: {}, wallet, packs, auth: [(req, _res, next) => ((req.user = { sub: "admin-1" }), next())] });
  const vendor = createVendorAiCreditsRouter({ db, env: {}, settings, wallet, packs, auth: [(req, _res, next) => ((req.user = { sub: "u1" }), next())], logger: quiet });
  const hidden = createVendorAiCreditsRouter({ db, env: { RENDER: "1" }, settings, wallet, packs, auth: [(_req, _res, next) => next()] });
  await withApp(
    (app) => {
      app.use("/api/admin/ai-usage", admin);
      app.use("/api/vendor/ai-credits", vendor);
      app.use("/hidden", hidden);
    },
    async (base) => {
      const post = (path, body) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      // motiv lipsă / prea scurt -> 400, nimic acordat
      assert.equal((await post("/api/admin/ai-usage/credits/bonus", { vendorId: "v1", credits: 5, reason: "x", requestId: "12345678" })).status, 400);
      assert.equal((await post("/api/admin/ai-usage/credits/bonus", { vendorId: "nu", credits: 5, reason: "motiv valid", requestId: "12345678" })).status, 404);
      assert.equal(bonusCalls.length, 0);
      const ok = await post("/api/admin/ai-usage/credits/bonus", { vendorId: "v1", credits: 5, reason: "eroare la încărcare", requestId: "12345678" });
      assert.equal(ok.status, 200);
      assert.deepEqual(bonusCalls[0], { vendorId: "v1", credits: 5, reason: "eroare la încărcare", requestId: "12345678", userId: "admin-1" });
      // pachete
      assert.equal((await (await fetch(`${base}/api/admin/ai-usage/credits/packs`)).json()).packs.length, 2);
      assert.equal((await post("/api/admin/ai-usage/credits/packs", { name: "Nou", credits: 10, priceCents: 900 })).status, 201);
      assert.equal((await post("/api/admin/ai-usage/credits/packs", {})).status, 400);
      const put = (id) => fetch(`${base}/api/admin/ai-usage/credits/packs/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ isActive: false }) });
      assert.equal((await put("p1")).status, 200);
      assert.equal((await put("lipsa")).status, 404);
      // portofelul complet pentru Admin (inclusiv deficitul)
      const detail = await (await fetch(`${base}/api/admin/ai-usage/credits/vendors/v1`)).json();
      assert.deepEqual([detail.name, detail.wallet.deficit, detail.history[0].note], ["Ceramică Ana", 3, "eroare la încărcare"]);

      // furnizorul: sold pe găleți, fără deficit; pachete active cu numărul efectiv de credite după cumpărare
      const v = await (await fetch(`${base}/api/vendor/ai-credits`)).json();
      assert.equal(v.enabled, true);
      assert.equal(v.freeAssistant, true);
      assert.equal(v.debitActive, false);
      assert.equal(v.wallet.available, 5);
      assert.equal(JSON.stringify(v).includes("deficit"), false);
      const p = await (await fetch(`${base}/api/vendor/ai-credits/packs`)).json();
      assert.equal(p.packs.length, 1);
      assert.deepEqual(p.packs[0].quote, { packCredits: 50, compensated: 3, willBecomeAvailable: 47, availableAfter: 52 });
      assert.match(p.packs[0].text, /vor deveni disponibile 47 credite AI/);
      assert.equal((await post("/api/vendor/ai-credits/purchase", { packId: "p1" })).status, 503);
      assert.equal((await (await fetch(`${base}/api/vendor/ai-credits/summary`)).json()).credits, 5);
      // pe un server publicat, implicit ascuns
      assert.deepEqual(await (await fetch(`${base}/hidden/`)).json(), { enabled: false });
    }
  );
});

test("planuri tarifare: creditele lunare afișate vin din configurarea efectivă din Admin (implicit 20/100/300)", async () => {
  const { createVendorAiCreditsRouter, planAllowancesView } = await import("../../routes/vendorAiCreditsRoutes.js");
  assert.deepEqual(planAllowancesView({}), { basic: 20, pro: 100, business: 300 });
  assert.deepEqual(planAllowancesView({ basic: 0, pro: "x", business: 450, enterprise: 9 }), { basic: 0, pro: 100, business: 450 });

  const settings = fakeSettings();
  let refreshed = 0;
  settings.status = () => ({ available: settings.box.loaded ? true : null, overrides: settings.box.overrides });
  settings.refresh = async () => { refreshed += 1; settings.box.loaded = true; };
  const deny = (_req, res) => res.status(401).json({ error: "unauthorized" });
  await withApp(
    (app) => {
      // portofelul ascuns (server publicat) - planurile își arată totuși creditele
      app.use("/v", createVendorAiCreditsRouter({ db: {}, env: { RENDER: "1" }, settings, wallet: {}, packs: {}, auth: [deny], planAuth: [(_req, _res, next) => next()], logger: quiet }));
      app.use("/anon", createVendorAiCreditsRouter({ db: {}, env: {}, settings, wallet: {}, packs: {}, auth: [deny], planAuth: [deny], logger: quiet }));
    },
    async (base) => {
      let r = await (await fetch(`${base}/v/plan-allowances`)).json();
      assert.deepEqual(r, { planMonthlyCredits: { basic: 20, pro: 100, business: 300 }, source: "default", purchaseAvailable: false });
      assert.equal(refreshed, 1, "prima cerere așteaptă citirea configurării din Admin");

      settings.box.overrides = { planMonthlyCredits: { pro: 150, business: 500 } };
      r = await (await fetch(`${base}/v/plan-allowances`)).json();
      assert.deepEqual(r, { planMonthlyCredits: { basic: 20, pro: 150, business: 500 }, source: "admin", purchaseAvailable: false });
      assert.equal(refreshed, 1, "fără citiri suplimentare (cache-ul din aiSettings)");

      // restul rutelor portofelului rămân după autentificarea furnizorului
      assert.equal((await fetch(`${base}/v/summary`)).status, 401);
      assert.equal((await fetch(`${base}/anon/plan-allowances`)).status, 401);
    }
  );
});

test("Admin: ansamblul pe furnizori (sold, consum, bonus, achiziții, rambursări) și motivele de blocare a cumpărării", async () => {
  const sqls = [];
  const db = {
    vendor: { findMany: async () => [{ id: "v1", displayName: "Ceramică Ana" }] },
    $queryRawUnsafe: async (sql, ...params) => {
      sqls.push({ sql, params });
      if (sql.includes(`FROM "AiCreditWallet"`)) return [{ vendorId: "v1", monthlyCredits: 40, monthlyAllowance: 100, bonusCredits: 5, purchasedCredits: 120, deficitCredits: 0, planCode: "pro", updatedAt: new Date("2026-12-20T10:00:00Z") }];
      return [{ vendorId: "v1", usedMonth: 60, usedTotal: 75, bonusGranted: 10, creditsPurchased: 200, creditsRefunded: 80, lastActivityAt: new Date("2026-12-21T10:00:00Z") }];
    },
    aiCreditPurchase: { groupBy: async ({ where }) => (assert.deepEqual(where.status.in, ["PAID", "REFUNDED", "PARTIALLY_REFUNDED"]), [{ vendorId: "v1", _count: { _all: 2 }, _sum: { priceCents: 3800, refundedCents: 1520 } }]) },
  };
  const router = createAdminAiUsageRouter({ db, monitor: createAiUsageMonitor({ persist: false }), settings: fakeSettings(), costAlerts: null, env: { RENDER: "1" }, auth: [(_req, _res, next) => next()] });
  await withApp(
    (app) => app.use("/api/admin/ai-usage", router),
    async (base) => {
      const r = await (await fetch(`${base}/api/admin/ai-usage/credits/overview`)).json();
      assert.equal(r.available, true);
      assert.equal(r.purchaseAvailable, false);
      assert.ok(r.purchaseBlockers.includes("deployed_server"));
      assert.deepEqual(r.items[0], {
        vendorId: "v1", name: "Ceramică Ana", planCode: "pro", available: 165, monthly: 40, monthlyAllowance: 100, bonus: 5, purchased: 120, deficit: 0,
        usedMonth: 60, usedTotal: 75, bonusGranted: 10, creditsPurchased: 200, creditsRefunded: 80, purchasesCount: 2, paidCents: 3800, refundedCents: 1520,
        lastActivityAt: "2026-12-21T10:00:00.000Z",
      });
      // doar citire: nicio scriere, consumul lunii pornește de la începutul lunii în ora României
      assert.ok(sqls.every((s) => /^\s*SELECT/i.test(s.sql)));
      assert.ok(sqls[1].params[1] instanceof Date);
    }
  );
});

test("Admin: evidența financiară - încasări, comisioane Stripe, costuri estimate pe surse, diferența doar cu un curs dat", async () => {
  const purchases = [
    { id: "p1", vendorId: "v1", packName: "100", credits: 100, priceCents: 4900, currency: "RON", status: "PAID", paidAt: new Date("2026-12-10T10:00:00Z"), refundedCents: 0, refundedCredits: 0, createdAt: new Date("2026-12-10T10:00:00Z"), stripePaymentIntentId: "pi_1", history: [{ at: "x", text: "Comision Stripe", stripeFee: { feeCents: 174, currency: "RON", netCents: 4726 } }] },
    { id: "p2", vendorId: "v1", packName: "50", credits: 50, priceCents: 2900, currency: "RON", status: "PARTIALLY_REFUNDED", paidAt: new Date("2026-12-11T10:00:00Z"), refundedCents: 1450, refundedCredits: 25, createdAt: new Date("2026-12-11T10:00:00Z"), stripePaymentIntentId: "pi_2", history: [] },
    { id: "p3", vendorId: "v1", packName: "50", credits: 50, priceCents: 2900, currency: "RON", status: "EXPIRED", paidAt: null, refundedCents: 0, refundedCredits: 0, createdAt: new Date("2026-12-12T10:00:00Z"), history: [] },
  ];
  const queries = [];
  const db = {
    vendor: { findMany: async () => [{ id: "v1", displayName: "Ceramică Ana" }], findUnique: async () => ({ userId: "u1" }) },
    invoice: { findMany: async () => [] },
    aiCreditInvoiceRequest: { findMany: async () => [] },
    aiCreditPurchase: { findMany: async ({ where }) => (queries.push(where), purchases.filter((p) => !where.status || p.status === where.status)) },
    $queryRawUnsafe: async (sql, ...params) => {
      queries.push(params);
      if (sql.includes(`"AiUsageStat"`)) {
        return [
          { feature: "product_analyze", category: "vendor_action", aiModel: "gpt-4.1", requests: 10, inputTokens: 30000n, outputTokens: 5000n, costMicroUsd: 100000n },
          { feature: "assistant_chat", category: "assistant_info", aiModel: "gpt-4.1-mini", requests: 50, inputTokens: 50000n, outputTokens: 10000n, costMicroUsd: 36000n },
        ];
      }
      return [{ debited: 20, fromMonthly: 15, fromBonus: 0, fromPurchased: 5 }];
    },
  };
  const router = createAdminAiUsageRouter({ db, monitor: createAiUsageMonitor({ persist: false }), settings: fakeSettings(), costAlerts: null, env: {}, auth: [(_req, _res, next) => next()] });
  await withApp(
    (app) => app.use("/api/admin/ai-usage", router),
    async (base) => {
      const r = await (await fetch(`${base}/api/admin/ai-usage/credits/finance?from=2026-12-01&to=2026-12-22&vendorId=v1`)).json();
      assert.deepEqual(r.period, { from: "2026-12-01", to: "2026-12-22" });
      // încasările: doar plățile confirmate (fără cea abandonată)
      assert.deepEqual(
        (({ refundsByType, refundIncidents, ...rest }) => rest)(r.receipts),
        { currency: "RON", purchasesPaid: 2, creditsSold: 150, creditsRefunded: 25, grossCents: 7800, refundedCents: 1450, stripeFeesCents: 174, stripeFeesKnown: 1, stripeFeesMissing: 1, netCents: 6176 }
      );
      assert.deepEqual(r.receipts.refundIncidents, { count: 0, excessCents: 0, items: [] });
      assert.equal(r.receipts.refundsByType.length, 4);
      assert.deepEqual([r.aiCosts.paidFeaturesUsd, r.aiCosts.freeFeaturesUsd, r.aiCosts.totalUsd, r.aiCosts.perCreditUsd], [0.1, 0.036, 0.136, 0.005]);
      assert.deepEqual([r.aiCosts.includedCreditsUsd, r.aiCosts.purchasedCreditsUsd], [0.075, 0.025]);
      assert.equal(r.aiCosts.basis, "estimated_from_tokens");
      assert.equal(r.difference, null); // fără curs: nicio diferență calculată
      // consumul furnizorului: rândurile utilizatorului lui, nu agregatul
      assert.ok(queries.some((q) => Array.isArray(q) && q[2] === "u1"));
      assert.equal(r.purchases[0].stripeFee.feeCents, 174);
      const withRate = await (await fetch(`${base}/api/admin/ai-usage/credits/finance?from=2026-12-01&to=2026-12-22&usdRon=4.5`)).json();
      assert.deepEqual(withRate.difference, { usdRon: 4.5, vsPurchasedCreditsCostCents: 6176 - 11, vsTotalAiCostCents: 6176 - 61 });
      const bad = await (await fetch(`${base}/api/admin/ai-usage/credits/finance?from=x&to=y&usdRon=abc`)).json();
      assert.equal(bad.difference, null);
      assert.match(bad.period.from, /^\d{4}-\d{2}-01$/);
    }
  );
});
