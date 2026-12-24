// Participarea opțională în marketplace (VendorService.marketplaceOptOut) - fără bază de date și fără rețea:
// sursa unică de vizibilitate, regulile per magazin / plan / decizie Admin, dependențele active, istoricul,
// golirea cache-urilor și faptul că schimbarea planului (downgrade) nu atinge preferința.
//
//   npm run -s test:backend:file -- src/services/marketplace/marketplaceParticipation.unit.test.js

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5/x";

const V = await import("../../lib/marketplaceVisibility.js");
const P = await import("./marketplaceParticipation.js");
const { findNonMarketplaceProductIds } = await import("./marketplaceCheckoutGuard.js");

const on = () => {
  V.setMarketplaceFieldsSupportedForTests(true);
  V.setMarketplaceOptOutSupportedForTests(true);
};
afterEach(() => {
  V.setMarketplaceFieldsSupportedForTests(null);
  V.setMarketplaceOptOutSupportedForTests(null);
});

const NOW = new Date("2027-03-01T10:00:00Z");
const plan = (planCode, paid = true) => ({
  planCode,
  subscription: paid ? { id: "sub" } : null,
  inGrace: false,
  plan: { code: planCode, meta: {} },
});

/* ---------------- sursa unică de vizibilitate ---------------- */

test("înainte de migrația participării: vizibilitatea e exact cea de azi (doar marketplaceStatus)", () => {
  V.setMarketplaceFieldsSupportedForTests(true);
  V.setMarketplaceOptOutSupportedForTests(false);
  assert.deepEqual(V.marketplaceEligibleClause(), { marketplaceStatus: "ELIGIBLE" });
  assert.deepEqual(V.marketplaceStatusSelect(), { marketplaceStatus: true });
  assert.equal(V.isMarketplaceEligibleStatus({ marketplaceStatus: "ELIGIBLE" }), true);
  assert.equal(V.isMarketplaceEligibleStatus({ marketplaceStatus: "ELIGIBLE", marketplaceOptOut: true }), true, "câmpul nu există încă");
});

test("după migrație: magazinul retras de furnizor dispare din toate filtrele marketplace", () => {
  on();
  assert.deepEqual(V.marketplaceEligibleClause(), { marketplaceStatus: "ELIGIBLE", marketplaceOptOut: false });
  assert.deepEqual(V.marketplaceStatusSelect(), { marketplaceStatus: true, marketplaceOptOut: true });
  assert.equal(V.marketplaceServiceWhere().marketplaceOptOut, false);
  assert.equal(V.marketplaceVendorWhere().services.some.marketplaceOptOut, false);
  assert.equal(JSON.stringify(V.marketplaceProductWhere()).includes('"marketplaceOptOut":false'), true);

  const base = { isActive: true, status: "ACTIVE", vendor: { isActive: true }, type: { code: "products" }, marketplaceStatus: "ELIGIBLE" };
  assert.equal(V.isMarketplaceService({ ...base, marketplaceOptOut: false }), true);
  assert.equal(V.isMarketplaceService({ ...base, marketplaceOptOut: true }), false);
  // câmp neselectat = închis (fail-closed), ca la marketplaceStatus
  assert.equal(V.isMarketplaceService(base), false);
  assert.equal(V.isMarketplaceEligibleStatus({ marketplaceStatus: "ELIGIBLE", marketplaceOptOut: true }), false);
  // preferința nu poate face vizibil un magazin neeligibil
  assert.equal(V.isMarketplaceEligibleStatus({ marketplaceStatus: "INDEPENDENT_ONLY", marketplaceOptOut: false }), false);
  assert.match(V.marketplaceServiceSql("s").strings.join("?"), /"marketplaceOptOut" = false/);
});

test("Târgul și Secret Santa citesc doar decizia Admin (neafectate de preferința online)", () => {
  on();
  assert.equal(V.isMarketplaceEligibleByAdmin({ marketplaceStatus: "ELIGIBLE", marketplaceOptOut: true }), true);
  assert.equal(V.isMarketplaceEligibleByAdmin({ marketplaceStatus: "INDEPENDENT_ONLY" }), false);
  const src = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  for (const f of ["../artfestFairEligibility.js", "../artfestFairInventoryService.js", "../secretSantaService.js"]) {
    assert.doesNotMatch(src(f), /isMarketplaceEligibleStatus/, f);
    assert.match(src(f), /isMarketplaceEligibleByAdmin/, f);
  }
});

test("coșul / checkout-ul marketplace refuză produsele magazinelor retrase; căutarea după imagine le exclude", async () => {
  on();
  let where = null;
  const db = { product: { findMany: async (args) => ((where = args.where), [{ id: "p2" }]) } };
  assert.deepEqual(await findNonMarketplaceProductIds(db, ["p1", "p2"]), ["p2"]);
  assert.deepEqual(where.service.is, { NOT: { marketplaceStatus: "ELIGIBLE", marketplaceOptOut: false } });
  const imageSearch = readFileSync(new URL("../../routes/imageSearchRoutes.js", import.meta.url), "utf8");
  assert.match(imageSearch, /s\."marketplaceOptOut" = false/);
});

test("doar sursa unică și serviciul participării folosesc câmpul marketplaceOptOut (niciun downgrade nu îl scrie)", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const allowed = new Set([
    join(root, "lib", "marketplaceVisibility.js"),
    join(root, "services", "marketplace", "marketplaceParticipation.js"),
    join(root, "routes", "imageSearchRoutes.js"),
  ]);
  const offenders = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".js") && !p.endsWith(".test.js") && !allowed.has(p) && readFileSync(p, "utf8").includes("marketplaceOptOut")) offenders.push(p);
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});

/* ---------------- regulile per magazin ---------------- */

test("starea: Pro / Business pot retrage un magazin eligibil; Basic nu; oricine poate readuce un magazin eligibil", () => {
  const pro = { isPaidPlan: true, planCode: "pro" };
  const basic = { isPaidPlan: false, planCode: "basic" };
  const proExpired = { isPaidPlan: false, planCode: "pro" };
  const eligible = { marketplaceStatus: "ELIGIBLE", marketplaceOptOut: false, isActive: true, status: "ACTIVE" };
  assert.equal(P.participationState(eligible, pro).canOptOut, true);
  assert.equal(P.participationState(eligible, { isPaidPlan: true, planCode: "business_legacy_29900" }).canOptOut, true);
  assert.equal(P.participationState(eligible, basic).canOptOut, false);
  assert.equal(P.participationState(eligible, basic).reason, "plan_required");
  assert.equal(P.participationState(eligible, proExpired).canOptOut, false);
  const out = { ...eligible, marketplaceOptOut: true };
  assert.deepEqual([P.participationState(out, basic).canOptIn, P.participationState(out, basic).inMarketplace], [true, false]);
  for (const status of ["INDEPENDENT_ONLY", "PENDING_REVIEW"]) {
    const s = P.participationState({ ...eligible, marketplaceStatus: status, marketplaceOptOut: true }, pro);
    assert.deepEqual([s.canOptIn, s.canOptOut, s.inMarketplace], [false, false, false], status);
  }
});

function fakeDb({ service, deps = {}, updateCount = 1 } = {}) {
  const calls = { updates: [], events: [], depWhere: {} };
  // deps: { model: [rânduri] }; where-ul primit e păstrat pentru verificarea filtrelor
  const list = (model) => ({ findMany: async ({ where }) => ((calls.depWhere[model] = where), deps[model] || []) });
  const db = {
    vendorService: {
      findFirst: async ({ where }) =>
        service && where.id === service.id && where.vendorId === service.vendorId ? { ...service } : null,
      updateMany: async (args) => (calls.updates.push(args), { count: updateCount }),
      findMany: async () => (service ? [service] : []),
    },
    product: { findMany: async () => [{ id: "p1" }] },
    homepageFeature: list("homepageFeature"),
    vendorCampaign: list("vendorCampaign"),
    collection: list("collection"),
    creatorCollaboration: list("creatorCollaboration"),
    influencerCollection: list("influencerCollection"),
    ad: list("ad"),
    marketplaceEligibilityEvent: { create: async (args) => (calls.events.push(args.data), args) },
  };
  db.$transaction = (fn) => fn(db);
  return { db, calls };
}

const store = (over = {}) => ({
  id: "s1",
  vendorId: "v1",
  isActive: true,
  status: "ACTIVE",
  marketplaceStatus: "ELIGIBLE",
  marketplaceOptOut: false,
  marketplaceOptOutChangedAt: null,
  profile: { displayName: "Atelier A", slug: "atelier-a" },
  ...over,
});
const set = (db, over) =>
  P.setMarketplaceParticipation({ db, vendorId: "v1", userId: "u1", serviceId: "s1", now: NOW, effective: plan("pro"), ...over });

test("Pro retrage magazinul: scriere condiționată, istoric, cache-uri golite; marketplaceStatus neatins", async () => {
  on();
  const { db, calls } = fakeDb({ service: store() });
  let notified = null;
  const off = V.onMarketplaceVisibilityChange((d) => (notified = d));
  const r = await set(db, { participate: false });
  off?.();
  assert.deepEqual(r, { serviceId: "s1", participate: false, changed: true });
  assert.deepEqual(calls.updates[0].where, { id: "s1", vendorId: "v1", marketplaceOptOut: false });
  assert.deepEqual(Object.keys(calls.updates[0].data).sort(), ["marketplaceOptOut", "marketplaceOptOutChangedAt", "marketplaceOptOutChangedById"]);
  assert.equal(calls.updates[0].data.marketplaceOptOut, true);
  assert.deepEqual([calls.events[0].action, calls.events[0].fromValue, calls.events[0].toValue, calls.events[0].actorRole], [P.PARTICIPATION_ACTION, "PARTICIPATING", "OPTED_OUT", "VENDOR"]);
  assert.equal(notified?.serviceId, "s1");
  assert.ok(P.PARTICIPATION_ACTION.length <= 48, "încape în MarketplaceEligibilityEvent.action VARCHAR(48)");
});

test("refuzuri: Basic, magazin neeligibil / în evaluare, magazinul altui furnizor, alegere invalidă, schimbare concurentă", async () => {
  on();
  const expect = async (promise, status, code) => {
    await assert.rejects(promise, (e) => e instanceof P.MarketplaceParticipationError && e.status === status && e.code === code);
  };
  await expect(set(fakeDb({ service: store() }).db, { participate: false, effective: plan("basic", true) }), 403, "plan_required");
  await expect(set(fakeDb({ service: store() }).db, { participate: false, effective: plan("pro", false) }), 403, "plan_required");
  for (const status of ["INDEPENDENT_ONLY", "PENDING_REVIEW"]) {
    const { db, calls } = fakeDb({ service: store({ marketplaceStatus: status, marketplaceOptOut: true }) });
    await expect(set(db, { participate: true }), 409, "not_eligible");
    assert.equal(calls.updates.length, 0);
  }
  await expect(set(fakeDb({ service: store({ vendorId: "altul" }) }).db, { participate: false }), 404, "store_not_found");
  await expect(set(fakeDb({ service: store() }).db, { participate: "false" }), 400, "invalid_choice");
  await expect(set(fakeDb({ service: store(), updateCount: 0 }).db, { participate: false }), 409, "concurrent_change");
});

test("dependențe în curs: retragerea e refuzată cu explicația și lista exactă, nimic oprit sau modificat", async () => {
  on();
  const END = new Date("2027-03-20T10:00:00Z");
  const { db, calls } = fakeDb({
    service: store(),
    deps: {
      homepageFeature: [{ id: "h1", type: "PRODUCT_OF_DAY", startsAt: NOW, endsAt: END }],
      vendorCampaign: [{ id: "c1", name: "Reduceri de primăvară", endsAt: END }],
      collection: [{ id: "k1", title: "Cadouri de 8 martie", promoEndsAt: null }],
      creatorCollaboration: [{ id: "cc1", status: "IN_PROGRESS", publishBy: null, profile: { displayName: "Ana", slug: "ana" } }],
      influencerCollection: [{ id: "i1", title: "Preferatele mele", influencer: { displayName: "Ioana" } }],
      ad: [{ id: "a1", title: "Banner primăvară", placement: "home_top", endAt: END }],
    },
  });
  await assert.rejects(set(db, { participate: false }), (e) => {
    assert.equal(e.code, "marketplace_dependencies");
    assert.match(e.message, /Nu le oprim și nu le modificăm automat/);
    assert.deepEqual(
      e.details.dependencies.map((d) => [d.type, d.id, d.label]),
      [
        ["homepage_feature", "h1", "Produsul zilei"],
        ["vendor_campaign", "c1", "Reduceri de primăvară"],
        ["artfest_promotion", "k1", "Cadouri de 8 martie"],
        ["creator_collaboration", "cc1", "Colaborare cu Ana"],
        ["influencer_collection", "i1", "Preferatele mele (Ioana)"],
        ["ad", "a1", "Banner primăvară"],
      ]
    );
    return true;
  });
  assert.deepEqual([calls.updates.length, calls.events.length], [0, 0]);

  // doar ce e în curs / programat: expiratele, inactivele, finalizatele și anulatele nu intră în filtre
  const w = calls.depWhere;
  assert.deepEqual(w.homepageFeature.endsAt, { gt: NOW });
  assert.deepEqual([w.vendorCampaign.isActive, w.vendorCampaign.OR], [true, [{ endsAt: null }, { endsAt: { gt: NOW } }]]);
  assert.deepEqual([w.collection.isActive, w.collection.promoEnabled, w.collection.OR], [true, true, [{ promoEndsAt: null }, { promoEndsAt: { gt: NOW } }]]);
  assert.deepEqual(w.creatorCollaboration.status.in, ["ACCEPTED", "IN_PROGRESS", "CONTENT_SUBMITTED"]);
  for (const done of ["PENDING", "COMPLETED", "CANCELED", "REJECTED"]) assert.ok(!w.creatorCollaboration.status.in.includes(done), done);
  assert.equal(w.influencerCollection.isActive, true);
  assert.equal(w.ad.isActive, true);
  assert.deepEqual(w.ad.AND[0], { OR: [{ endAt: null }, { endAt: { gt: NOW } }] }, "reclamele încheiate nu blochează");
  assert.ok(w.ad.AND[1].OR.some((c) => c.ctaUrl?.contains === "/magazin/atelier-a"));
  assert.ok(w.ad.AND[1].OR.some((c) => c.ctaUrl?.contains === "/produs/p1"), "reclamele spre produsele magazinului");
  // nicio condiție nu e suprascrisă: fiecare filtru are cel mult un OR la nivelul de sus
  for (const model of ["vendorCampaign", "collection"]) assert.equal(Object.keys(w[model]).filter((k) => k === "OR").length, 1);

  // nimic în curs -> retragerea e permisă
  const free = fakeDb({ service: store() });
  assert.equal((await set(free.db, { participate: false })).changed, true);

  // revenirea în marketplace nu verifică dependențele (nu ascunde nimic)
  const back = fakeDb({ service: store({ marketplaceOptOut: true }), deps: { ad: [{ id: "a1", title: "x", endAt: null }] } });
  assert.equal((await set(back.db, { participate: true, effective: plan("basic", true) })).changed, true);
});

test("revenirea pe Basic: preferința rămâne; Basic poate readuce singur magazinul eligibil („Continuă să vinzi gratuit”)", async () => {
  on();
  const { db, calls } = fakeDb({ service: store({ marketplaceOptOut: true }) });
  const listed = await P.listSalesChannels({ db, vendorId: "v1", effective: { ...plan("basic", true), artfestOrdersBps: 500, ownOrdersBps: 500 } });
  assert.deepEqual([listed.stores[0].optedOut, listed.stores[0].canOptIn, listed.stores[0].inMarketplace, listed.canChoose], [true, true, false, false]);
  const r = await set(db, { participate: true, effective: plan("basic", true) });
  assert.equal(r.changed, true);
  assert.equal(calls.updates[0].data.marketplaceOptOut, false);
  // aceeași valoare -> nicio scriere
  const same = fakeDb({ service: store() });
  assert.equal((await set(same.db, { participate: true })).changed, false);
  assert.equal(same.calls.updates.length, 0);
});

test("înainte de migrație: lista nu are magazine, iar schimbarea e refuzată clar (503)", async () => {
  V.setMarketplaceFieldsSupportedForTests(true);
  V.setMarketplaceOptOutSupportedForTests(false);
  const { db } = fakeDb({ service: store() });
  const listed = await P.listSalesChannels({ db, vendorId: "v1", effective: plan("pro") });
  assert.deepEqual([listed.supported, listed.stores.length], [false, 0]);
  await assert.rejects(set(db, { participate: false }), (e) => e.status === 503);
});

test("ruta furnizorului acceptă doar alegerea (participate), nu marketplaceStatus", () => {
  const route = readFileSync(new URL("../../routes/vendorSalesChannelsRoutes.js", import.meta.url), "utf8");
  assert.match(route, /ownVendorChain/);
  assert.doesNotMatch(route, /req\.body\??\.marketplaceStatus|marketplaceStatus:/);
  assert.match(route, /vendorId: req\.vendor\.id/);
});
