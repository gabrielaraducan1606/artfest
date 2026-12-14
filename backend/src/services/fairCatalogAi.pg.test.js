// Test de integrare OPT-IN pe un PostgreSQL LOCAL de test (NICIODATĂ DEV / producție): sugestiile AI ale
// catalogului târgului cu baza reală (tabelul nou + AiUsageDaily + legăturile produs-categorie) și un
// client AI FALS (fără rețea, fără OpenAI, fără cost).
//
// Rulare (bază locală cu schema + migrațiile catalogului aplicate):
//   CADOU_PG_URL=postgresql://postgres@127.0.0.1:<port>/<db> node --test --test-concurrency=1 src/services/fairCatalogAi.pg.test.js
// Testul ȘTERGE datele târgului și consumul AI al catalogului din baza indicată; refuză orice URL nelocal.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const PG_URL = process.env.CADOU_PG_URL || "";
const isLocal = /^postgres(ql)?:\/\/[^@]*@(127\.0\.0\.1|localhost):\d+\//.test(PG_URL);
const skip = !PG_URL ? "CADOU_PG_URL nesetat (test opt-in)" : !isLocal ? "CADOU_PG_URL trebuie să fie o bază LOCALĂ de test" : false;

const FEATURE = "fair_catalog_classify";
// fără AI_FAIR_CATALOG_ENABLED: AI-ul se pornește din Admin (coloana aiClassificationEnabled, SQL real)
const ENV = { AI_FAIR_CATALOG_OPENAI_API_KEY: "sk-test-local-only" };
const realFetch = globalThis.fetch;
let prisma, ai, adminSvc, cat;
const ids = {};

const AF_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWX";
const afCode = (n) => {
  let s = "";
  for (let i = 0; i < 8; i++) {
    s = AF_ALPHABET[n % AF_ALPHABET.length] + s;
    n = Math.floor(n / AF_ALPHABET.length);
  }
  return `AF${s}`;
};

// răspunsuri AI simulate, după denumirea produsului din cerere
const ANSWERS = {
  "Ursuleț croșetat": { categories: [{ slug: "creatii-crosetate", confidence: "high" }, { slug: "jucarii", confidence: "high" }], recipients: [{ slug: "pentru-copii", confidence: "high" }], note: "Jucărie croșetată." },
  "Lumânare parfumată cu scorțișoară": {
    categories: [{ slug: "lumanari-parfumate", confidence: "high" }],
    recipients: [
      { slug: "pentru-mama", confidence: "high" },
      { slug: "pentru-doamne", confidence: "high" },
      { slug: "pentru-educatoare", confidence: "medium" },
      { slug: "secret-santa", confidence: "medium" },
    ],
    note: "Lumânare parfumată, cadou potrivit pentru mai mulți destinatari.",
  },
  "Brățară din mărgele": { categories: [{ slug: "bijuterii-accesorii", confidence: "high" }], recipients: [{ slug: "pentru-doamne", confidence: "high" }, { slug: "pentru-persoana-iubita", confidence: "medium" }], note: "Bijuterie." },
};

function fakeClient({ failFirst = false } = {}) {
  const c = { calls: 0, titles: [], live: 0, maxLive: 0 };
  c.responses = {
    async create(request) {
      const n = ++c.calls;
      c.live++;
      c.maxLive = Math.max(c.maxLive, c.live);
      try {
        await new Promise((r) => setTimeout(r, 20));
        if (failFirst && n === 1) throw Object.assign(new Error("temporar"), { status: 503 });
        const text = request.input[0].content[0].text;
        const title = JSON.parse(text.slice(text.indexOf("{", text.indexOf("Produs (date"))))?.title;
        c.titles.push(title);
        const out = ANSWERS[title] || { categories: [], recipients: [], note: "" };
        return { output_text: JSON.stringify(out), usage: { input_tokens: 1200, output_tokens: 80 } };
      } finally {
        c.live--;
      }
    },
  };
  return c;
}

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = PG_URL;
  process.env.DIRECT_URL = PG_URL;
  process.env.OPENAI_API_KEY ||= "sk-test-local-only";
  globalThis.fetch = async (url) => {
    throw new Error(`rețea blocată în test: ${String(url)}`);
  };
  ({ prisma } = await import("../db.js"));
  ai = await import("./fairCatalogAiService.js");
  adminSvc = await import("./fairCatalogAdminService.js");
  cat = await import("./fairCatalogService.js");
  await seed();
});

after(async () => {
  globalThis.fetch = realFetch;
  if (prisma) await prisma.$disconnect();
});

async function seed() {
  const { ARTFEST_FAIR_KEY } = await import("../config/artfestFair.js");
  await prisma.$executeRawUnsafe(`TRUNCATE "ArtfestFairCatalogAiSuggestion","ArtfestFairCatalogPackaging","ArtfestFairCatalogItem","ArtfestFairCatalogItemCategory","ArtfestFairCatalogCategory","ArtfestFairCatalogSettings" CASCADE`);
  await prisma.$executeRawUnsafe(`TRUNCATE "ArtfestFair" CASCADE`);
  await prisma.aiUsageDaily.deleteMany({ where: { feature: { in: [FEATURE, "vendor_collections"] } } });
  const stamp = Date.now();
  ids.admin = (await prisma.user.create({ data: { email: `admin-ai-${stamp}@test.invalid`, role: "ADMIN" } })).id;
  const vUser = await prisma.user.create({ data: { email: `vendor-ai-${stamp}@test.invalid`, role: "VENDOR" } });
  const vendor = await prisma.vendor.create({ data: { displayName: "Atelier AI", delivery: [], userId: vUser.id } });
  const fair = await prisma.artfestFair.create({ data: { key: ARTFEST_FAIR_KEY, title: "Târgul de Crăciun", city: "Buzău", endsAt: new Date(Date.now() + 10 * 86400000), salesOpen: true, commissionBps: 1000 } });
  ids.fair = fair.id;
  const reg = await prisma.artfestFairRegistration.create({
    data: { fairId: fair.id, vendorId: vendor.id, submittedByUserId: vUser.id, participationType: "PARTICIPARE_FIZICA", contactName: "X", contactPhone: "0700000000", contactEmail: "x@test.invalid", termsAcceptedAt: new Date(), status: "APPROVED" },
  });
  let bc = 1;
  const item = (extra) =>
    prisma.artfestFairInventoryItem.create({
      data: { fairId: fair.id, variantKey: `manual:ai${bc}`, titleSnapshot: "Produs", priceSnapshotCents: 4500, finalPriceCents: 4500, barcode: afCode(700000 + bc++), declaredQty: 5, receivedQty: 5, availableQty: 5, status: "RECEIVED", receivedAt: new Date(), ...extra },
    });
  const v = { registrationId: reg.id, vendorId: vendor.id, storeNameSnapshot: "Atelier AI" };
  // produse adăugate MANUAL în inventar (fără produs marketplace)
  ids.BEAR = (await item({ ...v, titleSnapshot: "Ursuleț croșetat", imageUrlSnapshot: "https://cdn.artfest.ro/fair/bear.jpg" })).id;
  ids.CANDLE = (await item({ ...v, titleSnapshot: "Lumânare parfumată cu scorțișoară", imageUrlSnapshot: "https://cdn.artfest.ro/fair/candle.jpg" })).id;
  ids.BRACELET = (await item({ ...v, titleSnapshot: "Brățară din mărgele", imageUrlSnapshot: "https://cdn.artfest.ro/fair/bracelet.jpg" })).id;
  // produs Artfest folosit ca ambalaj: nu se clasifică
  ids.BAG = (await item({ titleSnapshot: "Pungă mică de cadou", priceSnapshotCents: 500, finalPriceCents: 500 })).id;

  await adminSvc.ensureCatalogSetup({ db: prisma, adminId: ids.admin });
  const [bag] = await prisma.artfestFairCatalogPackaging.findMany({ where: { fairId: fair.id, kind: "BAG" }, orderBy: { sortOrder: "asc" } });
  await adminSvc.updatePackaging({ id: bag.id, body: { inventoryItemId: ids.BAG, isActive: true }, adminId: ids.admin, db: prisma });
  await adminSvc.updateCatalogSettings({ body: { catalogEnabled: true }, adminId: ids.admin, db: prisma });
  // comutatorul AI: oprit implicit, pornit din Admin (fără variabile de mediu)
  assert.deepEqual(await ai.readAiSwitch(prisma), { ready: true, enabled: false });
  await assert.rejects(ai.classifyItems({ db: prisma, env: ENV, client: { responses: { create: async () => assert.fail("fără apel AI") } }, body: { itemIds: [ids.BEAR] } }), (e) => e.status === 503);
  await ai.setAiSwitch({ body: { enabled: true }, adminId: ids.admin, db: prisma });
  assert.deepEqual(await ai.readAiSwitch(prisma), { ready: true, enabled: true });
  const cats = await prisma.artfestFairCatalogCategory.findMany({ where: { fairId: fair.id } });
  ids.cat = Object.fromEntries(cats.map((c) => [c.slug, c.id]));
  cat.invalidateCatalogCache();
}

const list = (filter = "all") => adminSvc.listCatalogItems({ db: prisma, filter, env: ENV });
const usageRows = () => prisma.aiUsageDaily.findMany({ where: { feature: FEATURE } });
const classify = (itemIds, client, env = ENV) => ai.classifyItems({ db: prisma, env, client, adminId: ids.admin, retryDelayMs: 1, body: { itemIds } });

test("toate produsele noi: manualele se analizează, ambalajul nu; sugestiile se salvează și NU sunt publice", { skip }, async () => {
  const needed = await list("ai_needed");
  assert.deepEqual(new Set(needed.items.map((i) => i.id)), new Set([ids.BEAR, ids.CANDLE, ids.BRACELET]));
  const client = fakeClient();
  const r = await classify([ids.BEAR, ids.CANDLE, ids.BRACELET, ids.BAG], client);
  assert.deepEqual(r.results.map((x) => x.status), ["done", "done", "done", "skipped"]);
  assert.equal(client.calls, 3);
  assert.ok(client.maxLive <= ai.AI_SLOTS);

  const rows = await prisma.artfestFairCatalogAiSuggestion.findMany();
  assert.equal(rows.length, 3);
  assert.ok(rows.every((x) => x.status === "PENDING" && x.usedImage && x.model === "gpt-4.1-mini"));
  const candle = rows.find((x) => x.inventoryItemId === ids.CANDLE);
  assert.deepEqual(new Set(candle.categoryIds), new Set([ids.cat["lumanari-parfumate"], ids.cat["pentru-mama"], ids.cat["pentru-doamne"], ids.cat["pentru-educatoare"], ids.cat["secret-santa"]]));
  assert.equal(await prisma.artfestFairCatalogItemCategory.count(), 0, "nimic aplicat înainte de aprobare");
  const pub = cat.buildPublicCatalog(await cat.loadCatalogData({ db: prisma, scope: "public" }));
  assert.equal(pub.categories.length, 0, "fără destinatari publici înainte de aprobare");
  const after = await list();
  assert.equal(after.summary.aiPending, 3);
  assert.equal(after.summary.aiNeeded, 0);
});

test("a doua rulare nu mai apelează AI; produsul cu fotografie nouă se reanalizează SEPARAT", { skip }, async () => {
  const client = fakeClient();
  const r = await classify([ids.BEAR, ids.CANDLE, ids.BRACELET], client);
  assert.deepEqual(r.results.map((x) => x.status), ["cached", "cached", "cached"]);
  assert.equal(client.calls, 0);
  const est = await ai.estimateClassification({ db: prisma, env: ENV, body: { itemIds: [ids.BEAR, ids.CANDLE, ids.BRACELET] } });
  assert.equal(est.toAnalyze, 0);
  assert.equal(est.estimatedUsd, 0);

  // Admin schimbă fotografia de catalog a ursulețului
  await adminSvc.setItemFlags({ id: ids.BEAR, body: { imageUrl: "https://cdn.artfest.ro/fair/bear-2.jpg" }, adminId: ids.admin, db: prisma });
  const needed = await list("ai_needed");
  assert.deepEqual(needed.items.map((i) => i.id), [ids.BEAR]);
  assert.equal(needed.items[0].ai.stale, true);
  const r2 = await classify(needed.items.map((i) => i.id), client);
  assert.equal(r2.results[0].status, "done");
  assert.equal(client.calls, 1, "doar produsul modificat");
});

test("acceptare în bloc: doar adaugă, atribuirea manuală rămâne, selecția editată e respectată, filtrele publice se actualizează", { skip }, async () => {
  // atribuire MANUALĂ existentă, care nu e în sugestie
  await adminSvc.assignCategories({ body: { itemIds: [ids.BEAR], categoryIds: [ids.cat["cadouri-copii"]], mode: "add" }, adminId: ids.admin, db: prisma });
  // Admin exclude „Secret Santa” la lumânare, apoi acceptă tot
  const candle = (await prisma.artfestFairCatalogAiSuggestion.findUnique({ where: { inventoryItemId: ids.CANDLE } })).categoryIds;
  const r = await ai.acceptAiSuggestions({ db: prisma, adminId: ids.admin, body: { choices: { [ids.CANDLE]: candle.filter((c) => c !== ids.cat["secret-santa"]) } } });
  assert.equal(r.items, 3);
  const links = await prisma.artfestFairCatalogItemCategory.findMany();
  const has = (i, slug) => links.some((l) => l.inventoryItemId === i && l.categoryId === ids.cat[slug]);
  assert.ok(has(ids.BEAR, "cadouri-copii"), "manuala rămâne");
  assert.ok(has(ids.BEAR, "pentru-copii") && has(ids.BEAR, "jucarii"));
  assert.ok(has(ids.CANDLE, "pentru-mama") && has(ids.CANDLE, "pentru-doamne") && has(ids.CANDLE, "pentru-educatoare"));
  assert.ok(!has(ids.CANDLE, "secret-santa"), "exclusă de Admin");
  assert.ok(has(ids.BRACELET, "pentru-doamne") && has(ids.BRACELET, "pentru-persoana-iubita"));
  assert.equal((await prisma.artfestFairCatalogAiSuggestion.count({ where: { status: "ACCEPTED" } })), 3);

  // filtrele publice: din DB, fără AI
  const before = JSON.stringify(await usageRows());
  cat.invalidateCatalogCache();
  const { catalog } = await cat.getPublicCatalog({ db: prisma });
  const rec = Object.fromEntries(catalog.categories.filter((c) => c.kind === "RECIPIENT").map((c) => [c.slug, c]));
  assert.equal(rec["pentru-doamne"].count, 2);
  assert.equal(rec["pentru-copii"].count, 1);
  assert.ok(rec["pentru-copii"].image.startsWith("https://"), "fotografie reprezentativă dintr-un produs real");
  assert.ok(!rec["secret-santa"], "destinatar fără produse => ascuns");
  assert.ok(!rec["pentru-tata"]);
  const forMom = catalog.items.filter((i) => i.categories.includes("pentru-mama"));
  assert.deepEqual(forMom.map((i) => i.id), [ids.CANDLE]);
  assert.ok(!catalog.items.some((i) => i.id === ids.BAG), "ambalajul nu e în grila de produse");
  assert.equal(JSON.stringify(await usageRows()), before, "catalogul public nu consumă AI");

  // respingere după acceptare: nu mai e nimic în așteptare
  const rej = await ai.rejectAiSuggestions({ db: prisma, adminId: ids.admin, body: { itemIds: [ids.CANDLE] } });
  assert.equal(rej.rejected, 0);
});

test("pagina publică și serviciul catalogului nu importă AI-ul", { skip }, () => {
  for (const f of ["../routes/publicFairCatalogRoutes.js", "./fairCatalogService.js", "../routes/fairCatalogShareRoutes.js"]) {
    const src = fs.readFileSync(new URL(f, import.meta.url), "utf8");
    assert.ok(!/fairCatalogAiService|lib\/openai|from "openai"/.test(src), f);
  }
});

test("limite proprii catalogului: plafon zilnic, buget cu marjă pentru apeluri simultane, reîncercare prin cotă", { skip }, async () => {
  await prisma.artfestFairCatalogAiSuggestion.deleteMany();
  await prisma.aiUsageDaily.deleteMany({ where: { feature: FEATURE } });
  // un rând al altei funcții AI: nu trebuie atins
  const other = await prisma.aiUsageDaily.create({ data: { feature: "vendor_collections", scope: "global", subjectId: "all", day: "2099-01-01", requests: 7 } });

  // plafon zilnic 2: al treilea produs e refuzat fără apel
  const c1 = fakeClient();
  const r1 = await classify([ids.BEAR, ids.CANDLE, ids.BRACELET], c1, { ...ENV, AI_FAIR_CATALOG_DAILY_LIMIT: "2" });
  assert.equal(r1.results.filter((x) => x.status === "done").length, 2);
  assert.equal(r1.results.filter((x) => x.status === "limit").length, 1);
  assert.equal(c1.calls, 2);
  assert.equal(r1.stoppedReason, "global_daily_limit");

  // bugetul: costul deja consumat + marja pentru apelurile simultane => refuz înainte de apel
  await prisma.artfestFairCatalogAiSuggestion.deleteMany();
  const spent = (await usageRows()).find((x) => x.scope === "global").costMicroUsd;
  const budgetUsd = spent / 1e6 + 0.001; // sub marja a două apeluri
  const c2 = fakeClient();
  const r2 = await classify([ids.BEAR, ids.CANDLE], c2, { ...ENV, AI_FAIR_CATALOG_MONTHLY_BUDGET_USD: String(budgetUsd) });
  assert.equal(c2.calls, 0);
  assert.equal(r2.stoppedReason, "monthly_budget");

  // buget mic, apeluri simultane + o reîncercare: costul total nu depășește bugetul
  await prisma.aiUsageDaily.deleteMany({ where: { feature: FEATURE } });
  const cfg = ai.getFairCatalogAiConfig(ENV, { adminEnabled: true });
  const budget = 3 * ai.perItemEstimateUsd(cfg);
  const c3 = fakeClient({ failFirst: true });
  await classify([ids.BEAR, ids.CANDLE, ids.BRACELET], c3, { ...ENV, AI_FAIR_CATALOG_MONTHLY_BUDGET_USD: String(budget) });
  const g = (await usageRows()).find((x) => x.scope === "global");
  assert.ok(g.costMicroUsd <= Math.round(budget * 1e6), `${g.costMicroUsd} > ${budget * 1e6}`);
  assert.ok(g.requests >= 2, "reîncercarea trece tot prin cotă");
  assert.ok(g.failures >= 1);

  // lock-urile / rândurile sunt doar ale catalogului; cealaltă funcție AI e neatinsă
  const subjects = new Set((await usageRows()).map((x) => x.subjectId));
  assert.ok([...subjects].every((s) => s === "all" || s.startsWith(`fair:${ids.fair}:w`)));
  assert.equal((await prisma.aiUsageDaily.findUnique({ where: { id: other.id } })).requests, 7);
});
