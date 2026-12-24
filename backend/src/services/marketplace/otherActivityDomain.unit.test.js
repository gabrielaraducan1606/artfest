// „Alt domeniu de activitate” - teste fără bază de date și fără rețea (baza e simulată în memorie):
// garda Admin la eligibilitate, tipurile de servicii permise, textul promptului AI după tipul magazinului
// și separarea explorare / activare în rutele de onboarding (control static).
//
//   npm run test:backend:file -- src/services/marketplace/otherActivityDomain.unit.test.js

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5/x";

const V = await import("../../lib/marketplaceVisibility.js");
const E = await import("./marketplaceEligibility.js");
const A = await import("../../ai/productAiAudience.js");

V.setMarketplaceFieldsSupportedForTests(true);
after(() => V.setMarketplaceFieldsSupportedForTests(null));

const ADMIN = { userId: "admin-1", role: "ADMIN" };
const REASON = "Verificare test: schimbare de status cu motiv.";

function fakeDb({ domain = "OTHER", status = "INDEPENDENT_ONLY" } = {}) {
  const writes = [];
  const service = { id: "s1", vendorId: "v1", marketplaceStatus: status, createdAt: new Date("2026-01-01"), vendor: { activityDomain: domain } };
  const tx = {
    vendorService: {
      findUnique: async () => service,
      updateMany: async (args) => (writes.push(["updateMany", args]), { count: 1 }),
    },
    marketplaceEligibilityEvent: {
      create: async (args) => (writes.push(["event", args]), { id: "e1" }),
      findFirst: async () => null,
    },
    product: { findMany: async () => [], update: async () => ({}) },
  };
  return {
    writes,
    vendor: { findUnique: async () => ({ activityDomain: domain }) },
    $transaction: async (fn) => fn(tx),
  };
}

/* ---------------- garda Admin ---------------- */

test("Admin nu poate trece în marketplace un magazin al unui furnizor „Alt domeniu” (ELIGIBLE / PENDING_REVIEW)", async () => {
  for (const toStatus of ["ELIGIBLE", "PENDING_REVIEW"]) {
    const db = fakeDb();
    await assert.rejects(
      E.changeStoreMarketplaceStatus({ db, serviceId: "s1", toStatus, reason: REASON, actor: ADMIN }),
      (err) => err.status === 409 && err.code === "activity_domain_other"
    );
    assert.equal(db.writes.length, 0, "nimic scris");
  }
});

test("furnizor handmade: Adminul schimbă statusul ca înainte", async () => {
  const db = fakeDb({ domain: "HANDMADE_EVENTS", status: "ELIGIBLE" });
  await E.changeStoreMarketplaceStatus({ db, serviceId: "s1", toStatus: "INDEPENDENT_ONLY", reason: REASON, actor: ADMIN }).catch(() => {});
  assert.equal(db.writes[0]?.[0], "updateMany");
  assert.equal(db.writes[0][1].data.marketplaceStatus, "INDEPENDENT_ONLY");
});

/* ---------------- tipuri de servicii ---------------- */

test("furnizor „Alt domeniu”: doar magazin online; furnizor handmade: neschimbat", async () => {
  const other = fakeDb();
  const handmade = fakeDb({ domain: "HANDMADE_EVENTS" });
  const products = { code: "products" };
  const events = { code: "photo_video" };
  assert.equal(await E.otherDomainServiceTypesBlock(other, "v1", [products]), null);
  const block = await E.otherDomainServiceTypesBlock(other, "v1", [products, events]);
  assert.equal(block.status, 409);
  assert.equal(block.error, "service_type_unavailable_for_domain");
  assert.deepEqual(block.blocked, ["photo_video"]);
  assert.equal(await E.otherDomainServiceTypesBlock(handmade, "v1", [events]), null);
});

test("înainte de migrație: nicio restricție nouă", async () => {
  V.setMarketplaceFieldsSupportedForTests(false);
  try {
    assert.equal(await E.otherDomainServiceTypesBlock(fakeDb(), "v1", [{ code: "photo_video" }]), null);
  } finally {
    V.setMarketplaceFieldsSupportedForTests(true);
  }
});

/* ---------------- AI: textul promptului ---------------- */

const PROMPT = `
${A.ANALYZE_INTRO.marketplace}
- Exemple bune:
  "${A.ANALYZE_TITLE_EXAMPLES.marketplace.join('"\n  "')}"
Categorii permise:
x`;

test("AI: magazin marketplace = promptul de azi, neschimbat", () => {
  assert.equal(A.adaptAnalyzePrompt(PROMPT, "marketplace"), PROMPT);
  assert.equal(A.adaptOrderAssistantPrompt(A.ORDER_ASSISTANT_INTRO.marketplace, "marketplace"), A.ORDER_ASSISTANT_INTRO.marketplace);
});

test("AI: magazin independent = fără presupunerea handmade, exemple neutre", () => {
  const out = A.adaptAnalyzePrompt(PROMPT, "independent");
  assert.ok(out.includes(A.ANALYZE_INTRO.independent));
  assert.ok(!/handmade din imagini/.test(out));
  for (const example of A.ANALYZE_TITLE_EXAMPLES.marketplace) assert.ok(!out.includes(example));
  assert.ok(out.includes(A.INDEPENDENT_CATEGORY_NOTE));
  assert.ok(A.adaptOrderAssistantPrompt(A.ORDER_ASSISTANT_INTRO.marketplace, "independent").includes("magazin online independent"));
});

test("AI: textul folosit în rută există exact în prompturile din aiRoutes.js", () => {
  const src = readFileSync(new URL("../../routes/aiRoutes.js", import.meta.url), "utf8");
  assert.ok(src.includes(A.ANALYZE_INTRO.marketplace));
  assert.ok(src.includes(A.ORDER_ASSISTANT_INTRO.marketplace));
  for (const example of A.ANALYZE_TITLE_EXAMPLES.marketplace) assert.ok(src.includes(`"${example}"`));
  assert.ok(src.includes("Categorii permise:"));
  // creditele: aceeași contorizare pe ambele rute
  assert.ok(src.includes('meterAiRoute("product_analyze")'));
  assert.ok(src.includes('meterAiRoute("product_order_assistant")'));
});

test("AI: publicul se ia doar din magazinul propriu (Admin: oricare); altfel textul de azi", async () => {
  const db = {
    product: { findUnique: async ({ where }) => (where.id === "p1" ? { serviceId: "s1" } : null) },
    vendorService: {
      findUnique: async ({ where }) => (where.id === "s1" ? { marketplaceStatus: "INDEPENDENT_ONLY", vendor: { userId: "u1" } } : null),
    },
  };
  const owner = { sub: "u1", role: "VENDOR" };
  assert.equal(await A.resolveProductAiAudience(db, { serviceId: "s1", user: owner }), "independent");
  assert.equal(await A.resolveProductAiAudience(db, { productId: "p1", user: owner }), "independent");
  assert.equal(await A.resolveProductAiAudience(db, { serviceId: "s1", user: { sub: "u2", role: "VENDOR" } }), "marketplace");
  assert.equal(await A.resolveProductAiAudience(db, { serviceId: "s1", user: { sub: "a", role: "ADMIN" } }), "independent");
  assert.equal(await A.resolveProductAiAudience(db, { serviceId: "nu-exista", user: owner }), "marketplace");
  assert.equal(await A.resolveProductAiAudience(db, { user: owner }), "marketplace");
  const broken = { vendorService: { findUnique: async () => { throw new Error("db"); } } };
  assert.equal(await A.resolveProductAiAudience(broken, { serviceId: "s1", user: owner }), "marketplace");
});

/* ---------------- explorare vs activare (control static) ---------------- */

test("PUT (preferință / „Mă interesează”) nu mai schimbă domeniul; activarea e o rută separată, cu confirmare", () => {
  const src = readFileSync(new URL("../../routes/vendorOnboardingRoutes.js", import.meta.url), "utf8");
  const put = src.slice(src.indexOf('router.put("/"'), src.indexOf("const ActivateInput"));
  assert.ok(!put.includes("applyDeclaredActivityDomain"), "PUT nu aplică domeniul");
  const activate = src.slice(src.indexOf('router.post("/activate-domain"'));
  assert.ok(activate.includes("applyDeclaredActivityDomain"));
  assert.ok(src.includes('confirmed: z.literal(true)'));
  assert.ok(activate.includes('"store_exists"'), "doar înainte de primul magazin online");
});

/* ---------------- clasificarea per magazin (VendorService.activityDomain) ---------------- */

test("domeniul efectiv: al magazinului dacă există, altfel al contului", () => {
  assert.equal(V.effectiveStoreDomain({ activityDomain: null, vendor: { activityDomain: "OTHER" } }), "OTHER");
  assert.equal(V.effectiveStoreDomain({ activityDomain: "HANDMADE_EVENTS", vendor: { activityDomain: "OTHER" } }), "HANDMADE_EVENTS");
  assert.equal(V.effectiveStoreDomain({ activityDomain: "OTHER", vendor: { activityDomain: "HANDMADE_EVENTS" } }), "OTHER");
  assert.equal(V.effectiveStoreDomain({}), "HANDMADE_EVENTS");
});

test("magazin nou: cont handmade poate cere un magazin „Alt domeniu” doar după migrație; cont OTHER nu poate cere handmade", async () => {
  const handmade = fakeDb({ domain: "HANDMADE_EVENTS" });
  const other = fakeDb({ domain: "OTHER" });
  V.setStoreActivityDomainSupportedForTests(true);
  try {
    // „Alt domeniu” oprit temporar (config/vendorOnboarding.js, 2026-12-24): un cont handmade nu mai activează
    // un magazin nou „Alt domeniu”; conturile deja „Alt domeniu” își păstrează comportamentul (mai jos)
    await assert.rejects(E.newStoreMarketplaceData(handmade, "v1", { requestedDomain: "OTHER" }), (e) => e.status === 409 && e.code === "option_unavailable");
    assert.deepEqual(await E.newStoreMarketplaceData(handmade, "v1", { requestedDomain: "HANDMADE_EVENTS" }), {});
    assert.deepEqual(await E.newStoreMarketplaceData(handmade, "v1"), {});
    await assert.rejects(E.newStoreMarketplaceData(other, "v1", { requestedDomain: "HANDMADE_EVENTS" }), (e) => e.status === 409 && e.code === "domain_restricted");
    assert.deepEqual(await E.newStoreMarketplaceData(other, "v1"), { marketplaceStatus: "INDEPENDENT_ONLY" });
    assert.deepEqual(await E.newStoreMarketplaceData(other, "v1", { requestedDomain: "OTHER" }), { marketplaceStatus: "INDEPENDENT_ONLY", activityDomain: "OTHER" });
    V.setStoreActivityDomainSupportedForTests(false);
    await assert.rejects(E.newStoreMarketplaceData(handmade, "v1", { requestedDomain: "OTHER" }), (e) => e.status === 409);
    // cont OTHER, fără migrație: tot exclusiv independent (comportamentul de azi)
    assert.deepEqual(await E.newStoreMarketplaceData(other, "v1", { requestedDomain: "OTHER" }), { marketplaceStatus: "INDEPENDENT_ONLY" });
  } finally {
    V.setStoreActivityDomainSupportedForTests(null);
  }
});

function storeDb({ vendorDomain, storeDomain, status }) {
  const writes = [];
  const service = { id: "s1", vendorId: "v1", marketplaceStatus: status, activityDomain: storeDomain, createdAt: new Date("2026-01-01"), vendor: { activityDomain: vendorDomain } };
  const tx = {
    vendorService: {
      findUnique: async () => service,
      updateMany: async (args) => (writes.push(["updateMany", args]), { count: 1 }),
      update: async (args) => (writes.push(["update", args]), {}),
    },
    marketplaceEligibilityEvent: { create: async (args) => (writes.push(["event", args.data.action, args.data.toValue]), { id: "e1" }), findFirst: async () => null },
    product: { findMany: async () => [], update: async () => ({}) },
    vendor: {
      findUnique: async () => ({ id: "v1", activityDomain: vendorDomain, activityDomainConfirmedAt: null }),
      update: async (args) => (writes.push(["vendor.update", args.data.activityDomain]), {}),
    },
  };
  return { writes, $transaction: async (fn) => fn(tx) };
}

test("garda Admin folosește domeniul MAGAZINULUI: cont OTHER + magazin handmade => poate intra în marketplace", async () => {
  V.setStoreActivityDomainSupportedForTests(true);
  try {
    const db = storeDb({ vendorDomain: "OTHER", storeDomain: "HANDMADE_EVENTS", status: "INDEPENDENT_ONLY" });
    await E.changeStoreMarketplaceStatus({ db, serviceId: "s1", toStatus: "ELIGIBLE", reason: REASON, actor: ADMIN }).catch(() => {});
    assert.equal(db.writes[0]?.[1]?.data?.marketplaceStatus, "ELIGIBLE");
    const blocked = storeDb({ vendorDomain: "HANDMADE_EVENTS", storeDomain: "OTHER", status: "INDEPENDENT_ONLY" });
    await assert.rejects(E.changeStoreMarketplaceStatus({ db: blocked, serviceId: "s1", toStatus: "ELIGIBLE", reason: REASON, actor: ADMIN }), (e) => e.code === "activity_domain_other");
    assert.equal(blocked.writes.length, 0);
  } finally {
    V.setStoreActivityDomainSupportedForTests(null);
  }
});

test("Admin: magazin trecut pe „Alt domeniu” iese din marketplace în aceeași tranzacție; celelalte nu sunt atinse", async () => {
  V.setStoreActivityDomainSupportedForTests(true);
  try {
    const db = storeDb({ vendorDomain: "HANDMADE_EVENTS", storeDomain: null, status: "ELIGIBLE" });
    const r = await E.changeStoreActivityDomain({ db, serviceId: "s1", toDomain: "OTHER", reason: REASON, actor: ADMIN });
    assert.equal(r.effectiveDomain, "OTHER");
    assert.equal(r.marketplaceStatus, "INDEPENDENT_ONLY");
    assert.deepEqual(db.writes[0][1].where, { id: "s1", activityDomain: null }, "doar acest magazin");
    assert.deepEqual(db.writes.filter((w) => w[0] === "event").map((w) => w[1]), ["store_activity_domain_change", "store_status_change"]);
    // înapoi la handmade: NU revine automat în marketplace
    const back = storeDb({ vendorDomain: "HANDMADE_EVENTS", storeDomain: "OTHER", status: "INDEPENDENT_ONLY" });
    const r2 = await E.changeStoreActivityDomain({ db: back, serviceId: "s1", toDomain: "HANDMADE_EVENTS", reason: REASON, actor: ADMIN });
    assert.equal(r2.marketplaceStatus, "INDEPENDENT_ONLY");
    assert.ok(!back.writes.some((w) => w[0] === "update"));
    await assert.rejects(E.changeStoreActivityDomain({ db: back, serviceId: "s1", toDomain: "OTHER", reason: REASON, actor: { userId: "u", role: "VENDOR" } }), (e) => e.status === 403);
    V.setStoreActivityDomainSupportedForTests(false);
    await assert.rejects(E.changeStoreActivityDomain({ db: back, serviceId: "s1", toDomain: "OTHER", reason: REASON, actor: ADMIN }), (e) => e.status === 503);
  } finally {
    V.setStoreActivityDomainSupportedForTests(null);
  }
});

test("schimbarea domeniului CONTULUI păstrează domeniul magazinelor existente (doar cele noi îl moștenesc)", async () => {
  V.setStoreActivityDomainSupportedForTests(true);
  try {
    const db = storeDb({ vendorDomain: "HANDMADE_EVENTS", storeDomain: null, status: "ELIGIBLE" });
    const r = await E.changeVendorActivityDomain({ db, vendorId: "v1", toDomain: "OTHER", reason: REASON, actor: ADMIN });
    const pin = db.writes.find((w) => w[0] === "updateMany");
    assert.deepEqual(pin[1], { where: { vendorId: "v1", activityDomain: null }, data: { activityDomain: "HANDMADE_EVENTS" } });
    assert.ok(!db.writes.some((w) => w[0] === "update"), "statusul magazinelor nu se schimbă");
    assert.equal(r.toDomain, "OTHER");
  } finally {
    V.setStoreActivityDomainSupportedForTests(null);
  }
});
