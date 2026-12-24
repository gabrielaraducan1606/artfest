// Artfest Creators, etapa 1b: catalogul influencerilor pentru vânzători.
// Rutele reale (+ aprobarea reală din etapa 1a pentru un profil); DB în memorie,
// auth pe header, emailul simulat (fără rețea, fără emailuri reale).
//
// Rulare: node --experimental-test-module-mocks --test src/routes/creatorsCatalog.routes.test.js

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5";
// Izolare de .env-ul local: importul @prisma/client (lib/marketplaceVisibility.js) încarcă .env, dar nu
// suprascrie o variabilă deja setată. Gate-ul de conformitate rulează PORNIT, ca protecția reală (fără gate
// cerut => nu blochează); fără chei externe reale (emailul e oricum simulat).
process.env.INFLUENCER_COMPLIANCE_GATE_ENABLED = "1";
process.env.OPENAI_API_KEY = "";
process.env.RESEND_API_KEY = "";
process.env.STRIPE_SECRET_KEY = "";
process.env.JWT_SECRET = "test-secret";

import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";

import { createFakePrisma } from "../testkit/fakePrisma.js";

let fake;
const sentEmails = [];

mock.module("../db.js", {
  namedExports: { prisma: new Proxy({}, { get: (_t, key) => fake[key] }) },
});

mock.module("../api/auth.js", {
  namedExports: {
    authRequired(req, res, next) {
      const sub = req.headers["x-test-user"];
      if (!sub) return res.status(401).json({ error: "unauthorized" });
      const user = fake.tables.user.find((u) => u.id === sub);
      req.user = { sub, role: user?.role };
      next();
    },
    enforceTokenVersion: (_req, _res, next) => next(),
  },
});

mock.module("../lib/mailer.js", {
  namedExports: {
    async sendCreatorProfileStatusEmail(payload) {
      sentEmails.push(payload);
      return { messageId: `m_${sentEmails.length}` };
    },
  },
});

mock.module("../services/r2Storage.js", {
  namedExports: {
    buildPublicUrl: (key) => `https://cdn.test/${key}`,
    async uploadToR2() {
      throw new Error("no uploads in catalog tests");
    },
  },
});

let server;
let base;
let ctx;
let service;
let catalogService;

before(async () => {
  const catalogRoutes = (await import("./vendorCreatorsCatalogRoutes.js")).default;
  service = await import("../services/creators/creatorProfileService.js");
  catalogService = await import("../services/creators/creatorCatalogService.js");
  const app = express();
  app.use(express.json());
  app.use("/api/vendor/creators", catalogRoutes);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

const V = "/api/vendor/creators";

async function call(path, { as } = {}) {
  const headers = {};
  if (as) headers["x-test-user"] = as.id;
  const res = await fetch(`${base}${path}`, { headers });
  return { status: res.status, body: await res.json().catch(() => null), raw: res };
}

const social = (platform, handle, followersDeclared) => ({
  platform,
  url: `https://www.${platform.toLowerCase()}.com/${handle}`,
  handle,
  followersDeclared,
  avgViewsDeclared: null,
  engagementBps: null,
});

function snapshot(slug, over = {}) {
  return {
    displayName: over.displayName || slug,
    slug,
    bio: "Creez conținut despre handmade și cadouri de mai mulți ani, pentru o comunitate activă.",
    avatarUrl: `https://cdn.test/creators/${slug}/1.jpg`,
    city: "Cluj-Napoca",
    niches: ["lifestyle"],
    preferredCategories: [],
    contentLanguages: ["ro"],
    socials: [social("INSTAGRAM", slug, 1000)],
    portfolio: [],
    ...over,
  };
}

let seq = 0;
/** Creează un influencer + profil Creators. `profile` suprascrie câmpurile profilului. */
function seedCreator(slug, { snap = {}, profile = {}, influencer = {}, user = {} } = {}) {
  seq += 1;
  const [u] = fake.seed("user", [{ email: `${slug}@private.ro`, phone: "0722000000", role: "INFLUENCER", status: "ACTIVE", locked: false, ...user }]);
  const [inf] = fake.seed("influencerProfile", [
    { userId: u.id, displayName: slug, referralCode: `R${seq}`, commissionBps: 1000, status: "ACTIVE", anonymizedAt: null, createdAt: new Date("2026-11-01T00:00:00Z"), ...influencer },
  ]);
  const approved = profile.status === undefined || profile.status === "APPROVED";
  const s = snapshot(slug, snap);
  const [p] = fake.seed("creatorProfile", [
    {
      influencerId: inf.id,
      slug,
      status: "APPROVED",
      displayName: s.displayName,
      niches: s.niches,
      preferredCategories: s.preferredCategories,
      approvedSnapshot: approved ? s : null,
      approvedAt: new Date(Date.UTC(2026, 10, 1 + seq)),
      acceptsProducts: true,
      acceptsPaid: false,
      indicativeFeeCents: null,
      typicalTurnaroundDays: 7,
      availableForCollabs: true,
      suspendedAt: null,
      pausedAt: null,
      ...profile,
    },
  ]);
  return { user: u, influencer: inf, profile: p };
}

beforeEach(() => {
  sentEmails.length = 0;
  seq = 0;
  fake = createFakePrisma();
  const [vendorUser, inactiveVendorUser, plainUser, admin, noStoreUser] = fake.seed("user", [
    { email: "v@t.ro", role: "VENDOR", status: "ACTIVE", locked: false },
    { email: "v-off@t.ro", role: "VENDOR", status: "ACTIVE", locked: false },
    { email: "u@t.ro", role: "USER", status: "ACTIVE", locked: false },
    { email: "adm@t.ro", role: "ADMIN", status: "ACTIVE", locked: false },
    { email: "v-none@t.ro", role: "VENDOR", status: "ACTIVE", locked: false },
  ]);
  fake.seed("vendor", [
    { userId: vendorUser.id, isActive: true, displayName: "Magazin" },
    { userId: inactiveVendorUser.id, isActive: false, displayName: "Închis" },
  ]);
  ctx = { vendorUser, inactiveVendorUser, plainUser, admin, noStoreUser };
});

const slugs = (res) => res.body.items.map((i) => i.slug);

/* ============================== acces ============================== */

test("acces: neautentificat 401; client / vânzător fără magazin / magazin dezactivat 403; vânzător activ și Admin 200", async () => {
  seedCreator("ana");
  assert.equal((await call(V)).status, 401);
  assert.equal((await call(`${V}/ana`)).status, 401);
  assert.equal((await call(`${V}/options`)).status, 401);
  assert.equal((await call(V, { as: ctx.plainUser })).status, 403);
  assert.equal((await call(V, { as: ctx.noStoreUser })).status, 403);
  assert.equal((await call(V, { as: ctx.inactiveVendorUser })).status, 403);
  const ok = await call(V, { as: ctx.vendorUser });
  assert.equal(ok.status, 200);
  assert.match(ok.raw.headers.get("cache-control") || "", /no-store/);
  assert.equal((await call(V, { as: ctx.admin })).status, 200);
});

/* ============================== vizibilitate ============================== */

test("vizibilitate: doar profilurile cu versiune aprobată, inclusiv în timpul reverificării; restul nu apar", async () => {
  seedCreator("vizibil");
  seedCreator("ciorna", { profile: { status: "DRAFT" } });
  // niciodată aprobat, în verificare / cu modificări cerute / respins: fără versiune aprobată => ascuns
  seedCreator("in-asteptare", { profile: { status: "PENDING" } });
  seedCreator("modificari-nepublicat", { profile: { status: "CHANGES_REQUESTED" } });
  seedCreator("respins", { profile: { status: "REJECTED" } });
  // profil publicat, retrimis spre verificare / cu modificări cerute: RĂMÂNE vizibil, cu versiunea aprobată
  seedCreator("retrimis", { profile: { status: "PENDING", approvedSnapshot: snapshot("retrimis", { displayName: "Retrimis Aprobat" }), displayName: "Nume Nou Neaprobat", hasUnpublishedChanges: true } });
  seedCreator("modificari", { profile: { status: "CHANGES_REQUESTED", approvedSnapshot: snapshot("modificari") } });
  // plasă de siguranță: un status neașteptat cu snapshot rămas nu e afișat
  seedCreator("respins-cu-snapshot", { profile: { status: "REJECTED", approvedSnapshot: snapshot("respins-cu-snapshot") } });
  seedCreator("suspendat", { profile: { suspendedAt: new Date() } });
  seedCreator("suspendat-in-verificare", { profile: { status: "PENDING", approvedSnapshot: snapshot("suspendat-in-verificare"), suspendedAt: new Date() } });
  seedCreator("pauza", { profile: { pausedAt: new Date() } });
  seedCreator("indisponibil", { profile: { availableForCollabs: false } });
  seedCreator("inf-dezactivat", { influencer: { status: "DISABLED" } });
  seedCreator("anonimizat", { influencer: { anonymizedAt: new Date() } });
  seedCreator("cont-blocat", { user: { locked: true } });
  seedCreator("cont-sters", { user: { status: "DELETED" } });
  seedCreator("fara-snapshot", { profile: { approvedSnapshot: null } });

  const res = await call(`${V}?sort=recent`, { as: ctx.vendorUser });
  assert.equal(res.status, 200);
  assert.deepEqual(slugs(res).sort(), ["modificari", "retrimis", "vizibil"]);
  assert.equal(res.body.total, 3);
  // modificările în verificare NU se văd: numele aprobat, nu cel nou
  const retrimis = res.body.items.find((i) => i.slug === "retrimis");
  assert.equal(retrimis.displayName, "Retrimis Aprobat");
  assert.ok(!JSON.stringify(res.body).includes("Nume Nou Neaprobat"));
  assert.equal((await call(`${V}/retrimis`, { as: ctx.vendorUser })).body.profile.displayName, "Retrimis Aprobat");
  assert.deepEqual(slugs(await call(`${V}?q=nume%20nou`, { as: ctx.vendorUser })), []);

  for (const hidden of ["ciorna", "in-asteptare", "modificari-nepublicat", "respins", "respins-cu-snapshot", "suspendat", "suspendat-in-verificare", "pauza", "indisponibil", "inf-dezactivat", "anonimizat", "cont-blocat", "cont-sters", "fara-snapshot", "nu-exista"]) {
    const page = await call(`${V}/${hidden}`, { as: ctx.vendorUser });
    assert.equal(page.status, 404, hidden);
    // același răspuns ca pentru un profil inexistent (statusul nu se dezvăluie)
    assert.equal(page.body.error, "creator_not_found", hidden);
  }
  for (const shown of ["vizibil", "retrimis", "modificari"]) assert.equal((await call(`${V}/${shown}`, { as: ctx.vendorUser })).status, 200, shown);
});

test("aprobarea reală din 1a => profilul apare; suspendarea din Admin => dispare imediat", async () => {
  const { profile } = seedCreator("flux", { profile: { status: "PENDING", approvedSnapshot: null, bio: "Bio de lucru suficient de lungă pentru a fi publicată în catalog.", displayName: "Flux Creator", avatarUrl: "https://cdn.test/creators/x/1.jpg" } });
  fake.seed("creatorSocialAccount", [{ profileId: profile.id, platform: "TIKTOK", url: "https://www.tiktok.com/@flux", handle: "@flux", followersDeclared: 5000, avgViewsDeclared: null, engagementBps: null }]);
  assert.deepEqual(slugs(await call(V, { as: ctx.vendorUser })), []);

  await service.adminModerate({ id: profile.id, action: "approve", adminId: ctx.admin.id });
  const listed = await call(V, { as: ctx.vendorUser });
  assert.deepEqual(slugs(listed), ["flux"]);
  assert.equal(listed.body.items[0].displayName, "Flux Creator");
  assert.equal(listed.body.items[0].socials[0].platform, "TIKTOK");

  // editarea copiei de lucru după aprobare NU apare până la o nouă aprobare
  fake.tables.creatorProfile.find((p) => p.id === profile.id).displayName = "Nume Nemoderat";
  assert.equal((await call(`${V}/flux`, { as: ctx.vendorUser })).body.profile.displayName, "Flux Creator");

  await service.adminModerate({ id: profile.id, action: "suspend", adminId: ctx.admin.id, reason: "Verificare în curs" });
  assert.deepEqual(slugs(await call(V, { as: ctx.vendorUser })), []);
  assert.equal((await call(`${V}/flux`, { as: ctx.vendorUser })).status, 404);
});

/* ============================== date private ============================== */

test("fără date private: email, telefon, id-uri de cont, comision de afiliere, motive de moderare", async () => {
  seedCreator("privat", {
    profile: { acceptsPaid: true, indicativeFeeCents: 50000, moderationMessage: "notă internă", suspendedReason: null },
  });
  const list = await call(V, { as: ctx.vendorUser });
  const page = await call(`${V}/privat`, { as: ctx.vendorUser });
  for (const body of [list.body, page.body]) {
    const json = JSON.stringify(body);
    for (const secret of ["privat@private.ro", "0722000000", "commissionBps", "referralCode", "influencerId", "userId", "notă internă", "moderationMessage", "email", "phone", "iban"]) {
      assert.ok(!json.toLowerCase().includes(secret.toLowerCase()), `${secret} expus`);
    }
  }
  const p = fake.tables.creatorProfile.find((x) => x.slug === "privat");
  assert.ok(!JSON.stringify(page.body).includes(p.id), "id-ul intern al profilului expus");
});

/* ============================== oferte ============================== */

test("oferte: doar versiunea APROBATĂ a ofertelor active și nedezactivate; în așteptare / respinse / inactive / dezactivate nu apar", async () => {
  const { profile } = seedCreator("oferte", { profile: { acceptsPaid: true, indicativeFeeCents: 30000 } });
  const rows = fake.seed("creatorOffer", [
    { profileId: profile.id, isActive: true, currentVersion: 1, reviewStatus: "APPROVED", approvedVersion: 1 },
    // aprobată v1, v2 în verificare => se vede v1
    { profileId: profile.id, isActive: true, currentVersion: 2, reviewStatus: "PENDING", approvedVersion: 1 },
    { profileId: profile.id, isActive: true, currentVersion: 1, reviewStatus: "PENDING", approvedVersion: null },
    { profileId: profile.id, isActive: true, currentVersion: 1, reviewStatus: "REJECTED", approvedVersion: null },
    { profileId: profile.id, isActive: true, currentVersion: 1, reviewStatus: "CHANGES_REQUESTED", approvedVersion: null },
    { profileId: profile.id, isActive: false, currentVersion: 1, reviewStatus: "APPROVED", approvedVersion: 1 },
    { profileId: profile.id, isActive: false, currentVersion: 1, reviewStatus: "APPROVED", approvedVersion: 1, disabledByAdminAt: new Date() },
    { profileId: profile.id, isActive: true, currentVersion: 1, reviewStatus: "APPROVED", approvedVersion: 1, disabledByAdminAt: new Date() },
  ]);
  const version = (offer, n, title, fee) => ({ offerId: offer.id, version: n, title, platform: "INSTAGRAM", contentType: "REEL", deliverables: [{ type: "REEL", count: 1 }], turnaroundDays: 5, type: "PAID", creatorFeeCents: fee, acceptsProduct: false, contentHash: `${offer.id}-${n}` });
  fake.seed("creatorOfferVersion", [
    version(rows[0], 1, "Aprobata simpla", 25000),
    version(rows[1], 1, "Aprobata veche", 30000),
    version(rows[1], 2, "Secret v2 in verificare", 99900),
    version(rows[2], 1, "Secret neaprobata", 99901),
    version(rows[3], 1, "Secret respinsa", 99902),
    version(rows[4], 1, "Secret modificari", 99903),
    version(rows[5], 1, "Secret inactiva", 99904),
    version(rows[6], 1, "Secret dezactivata", 99905),
    version(rows[7], 1, "Secret suspendata", 99906),
  ]);
  const list = await call(V, { as: ctx.vendorUser });
  assert.equal(list.body.items[0].offersCount, 2);
  const page = await call(`${V}/oferte`, { as: ctx.vendorUser });
  assert.deepEqual(page.body.profile.offers.map((o) => o.title), ["Aprobata simpla", "Aprobata veche"]);
  const veche = page.body.profile.offers[1];
  assert.equal(veche.price.creatorFeeCents, 30000);
  assert.equal(veche.price.final, false);
  assert.equal(veche.typeLabel, "Promovare plătită");
  assert.deepEqual(veche.deliverables, [{ type: "REEL", label: "Reel", count: 1 }]);
  const json = JSON.stringify([list.body, page.body]);
  assert.ok(!json.includes("Secret"));
  assert.ok(!/9990\d/.test(json));
  for (const key of ["reviewStatus", "reviewMessage", "contentHash", "createdByUserId", "approvedVersion"]) assert.ok(!json.includes(key), key);
});

/* ============================== prețuri ============================== */

test("tariful orientativ: suma cerută de influencer, marcată orientativă și nefinală; fără adaos aplicat în 1b", async () => {
  seedCreator("platit", { profile: { acceptsPaid: true, indicativeFeeCents: 45000 } });
  // tariful salvat dar colaborările plătite oprite => nu se afișează
  seedCreator("doar-produse", { profile: { acceptsPaid: false, indicativeFeeCents: 45000 } });
  const res = await call(`${V}?sort=recent`, { as: ctx.vendorUser });
  const byslug = Object.fromEntries(res.body.items.map((i) => [i.slug, i]));
  assert.deepEqual(byslug.platit.price, {
    creatorFeeCents: 45000,
    currency: "RON",
    indicative: true,
    final: false,
    markupApplied: false,
    markupBps: null,
    markupCents: null,
    estimatedVendorTotalCents: null,
  });
  assert.equal(byslug["doar-produse"].price.creatorFeeCents, null);
});

test("creatorPriceView: arhitectura adaosului (10% propus) calculează corect doar când e activat explicit", async () => {
  const { creatorPriceView } = await import("../lib/creatorPricing.js");
  assert.equal(creatorPriceView(10000).estimatedVendorTotalCents, null);
  const on = creatorPriceView(10000, { proposedBps: 1000, applied: true });
  assert.deepEqual([on.markupCents, on.estimatedVendorTotalCents, on.indicative, on.final], [1000, 11000, true, false]);
  assert.equal(creatorPriceView(null, { proposedBps: 1000, applied: true }).markupApplied, false);
  assert.equal(creatorPriceView(-5).creatorFeeCents, null);
});

/* ============================== filtre ============================== */

function seedFilterSet() {
  // grupa „home” întreagă, cu o excludere
  seedCreator("home-fara-lumanari", {
    snap: { displayName: "Ioana Grădină", niches: ["home_decor"], preferredCategories: ["group:home", "exclude:home_lumanari-parfumate"], socials: [social("INSTAGRAM", "ioana", 20000)] },
    profile: { acceptsProducts: true, acceptsPaid: true, indicativeFeeCents: 80000 },
  });
  // o singură categorie individuală din „home”
  seedCreator("doar-lumanari", {
    snap: { displayName: "Mara Lumină", niches: ["lifestyle", "home_decor"], preferredCategories: ["home_lumanari-parfumate"], socials: [social("TIKTOK", "mara", 150000)] },
    profile: { acceptsProducts: false, acceptsPaid: true, indicativeFeeCents: 20000 },
  });
  // valoare VECHE: grupă fără prefix => grupa întreagă
  seedCreator("vechi-decor", {
    snap: { displayName: "Ștefan Țepeș", niches: ["weddings"], preferredCategories: ["decor"], socials: [social("YOUTUBE", "stefan", 5000), social("INSTAGRAM", "stefan.ig", 3000)] },
    profile: { acceptsProducts: true, acceptsPaid: false },
  });
  // fără tarif declarat, dar acceptă plată
  seedCreator("fara-tarif", {
    snap: { displayName: "Radu Fără", niches: ["art"], preferredCategories: ["group:arta"], socials: [social("FACEBOOK", "radu", 900)] },
    profile: { acceptsProducts: true, acceptsPaid: true, indicativeFeeCents: null },
  });
}

test("căutare după nume: fără diacritice, fără majuscule, și după @handle", async () => {
  seedFilterSet();
  assert.deepEqual(slugs(await call(`${V}?q=stefan%20tepes`, { as: ctx.vendorUser })), ["vechi-decor"]);
  assert.deepEqual(slugs(await call(`${V}?q=GR%C4%82DIN`, { as: ctx.vendorUser })), ["home-fara-lumanari"]);
  assert.deepEqual(slugs(await call(`${V}?q=mara`, { as: ctx.vendorUser })), ["doar-lumanari"]);
  assert.deepEqual(slugs(await call(`${V}?q=nimeni`, { as: ctx.vendorUser })), []);
  // căutarea nu atinge emailul (date private)
  assert.deepEqual(slugs(await call(`${V}?q=private.ro`, { as: ctx.vendorUser })), []);
});

test("filtre simple: nișă, platformă, tip colaborare, buget", async () => {
  seedFilterSet();
  const get = async (qs) => slugs(await call(`${V}?sort=recent&${qs}`, { as: ctx.vendorUser })).sort();
  assert.deepEqual(await get("niche=home_decor"), ["doar-lumanari", "home-fara-lumanari"]);
  assert.deepEqual(await get("platform=instagram"), ["home-fara-lumanari", "vechi-decor"]);
  assert.deepEqual(await get("platform=TIKTOK,FACEBOOK"), ["doar-lumanari", "fara-tarif"]);
  assert.deepEqual(await get("collab=products"), ["fara-tarif", "home-fara-lumanari", "vechi-decor"]);
  assert.deepEqual(await get("collab=paid"), ["doar-lumanari", "fara-tarif", "home-fara-lumanari"]);
  // bugetul în lei vs tariful influencerului (fără tarif declarat => nu apare)
  assert.deepEqual(await get("budgetMax=300"), ["doar-lumanari"]);
  assert.deepEqual(await get("budgetMax=800"), ["doar-lumanari", "home-fara-lumanari"]);
  // valori necunoscute de nișă / platformă sunt ignorate, nu golesc lista
  assert.equal((await get("niche=inexistenta")).length, 4);
});

test("grupe de categorii: group:, exclude: și valori vechi rezolvate prin expandCreatorCategories", async () => {
  seedFilterSet();
  const get = async (qs) => slugs(await call(`${V}?sort=recent&${qs}`, { as: ctx.vendorUser })).sort();
  // categoria EXCLUSĂ din grupa „home” nu potrivește profilul cu grupa întreagă
  assert.deepEqual(await get("category=home_lumanari-parfumate"), ["doar-lumanari"]);
  // o altă categorie din „home” => doar grupa întreagă (fără cea exclusă)
  const otherHome = catalogService.catalogOptions().categories.find((c) => c.group === "home" && c.value !== "home_lumanari-parfumate").value;
  assert.deepEqual(await get(`category=${encodeURIComponent(otherHome)}`), ["home-fara-lumanari"]);
  // filtrul pe grupa întreagă => ambele (suprapunere pe subcategorii)
  assert.deepEqual(await get("category=group:home"), ["doar-lumanari", "home-fara-lumanari"]);
  // grupa veche „decor” (fără prefix) = grupa întreagă
  const decorKey = catalogService.catalogOptions().categories.find((c) => c.group === "decor").value;
  assert.deepEqual(await get(`category=${encodeURIComponent(decorKey)}`), ["vechi-decor"]);
  assert.deepEqual(await get("category=group:decor"), ["vechi-decor"]);
  // categorie inexistentă => 400 (nu se lărgește rezultatul)
  const bad = await call(`${V}?category=nu-exista`, { as: ctx.vendorUser });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, "invalid_category");
  assert.equal((await call(`${V}?category=group:nu-exista`, { as: ctx.vendorUser })).status, 400);
});

test("filtre combinate + sortări", async () => {
  seedFilterSet();
  const get = async (qs) => slugs(await call(`${V}?${qs}`, { as: ctx.vendorUser }));
  assert.deepEqual(await get("category=group:home&collab=paid&budgetMax=500"), ["doar-lumanari"]);
  assert.deepEqual(await get("category=group:home&collab=products"), ["home-fara-lumanari"]);
  assert.deepEqual(await get("niche=home_decor&platform=INSTAGRAM&collab=paid"), ["home-fara-lumanari"]);
  assert.deepEqual(await get("niche=weddings&collab=paid"), []);

  assert.deepEqual(await get("sort=followers"), ["doar-lumanari", "home-fara-lumanari", "vechi-decor", "fara-tarif"]);
  // tarif crescător: profilurile fără tarif la final
  assert.deepEqual((await get("sort=fee_asc")).slice(0, 2), ["doar-lumanari", "home-fara-lumanari"]);
  assert.deepEqual(await get("sort=recent"), ["fara-tarif", "vechi-decor", "doar-lumanari", "home-fara-lumanari"]);
  // relevanță: mai multe potriviri de nișă câștigă
  assert.deepEqual((await get("niche=lifestyle,home_decor")).slice(0, 1), ["doar-lumanari"]);
  // buget invalid => 400
  assert.equal((await call(`${V}?budgetMax=0`, { as: ctx.vendorUser })).status, 400);
  assert.equal((await call(`${V}?budgetMax=abc`, { as: ctx.vendorUser })).status, 400);
});

/* ============================== paginare ============================== */

test("paginare pe server: pagina cerută, total, pageSize plafonat", async () => {
  for (let i = 1; i <= 30; i += 1) seedCreator(`c${String(i).padStart(2, "0")}`);
  const first = await call(`${V}?sort=recent&pageSize=12`, { as: ctx.vendorUser });
  assert.equal(first.body.items.length, 12);
  assert.deepEqual([first.body.total, first.body.pages, first.body.page], [30, 3, 1]);
  assert.equal(first.body.items[0].slug, "c30");
  const third = await call(`${V}?sort=recent&pageSize=12&page=3`, { as: ctx.vendorUser });
  assert.equal(third.body.items.length, 6);
  assert.equal(third.body.items.at(-1).slug, "c01");
  const all = new Set();
  for (let page = 1; page <= 3; page += 1) for (const s of slugs(await call(`${V}?sort=recent&pageSize=12&page=${page}`, { as: ctx.vendorUser }))) all.add(s);
  assert.equal(all.size, 30);
  assert.equal((await call(`${V}?pageSize=500`, { as: ctx.vendorUser })).body.items.length, 24);
  assert.deepEqual((await call(`${V}?page=99`, { as: ctx.vendorUser })).body.items, []);
});

/* ============================== pagina profilului ============================== */

test("pagina influencerului: prezentare, portofoliu, rețele, nișe, categorii, colaborări, tarif orientativ", async () => {
  seedCreator("detaliu", {
    snap: {
      displayName: "Elena Detaliu",
      niches: ["home_decor", "necunoscuta"],
      preferredCategories: ["group:home", "exclude:home_lumanari-parfumate", "cadouri_anime-manga", "valoare-necunoscuta"],
      socials: [social("INSTAGRAM", "elena", 12000), social("TIKTOK", "elena.tt", 4000)],
      portfolio: [
        { id: "p1", kind: "IMAGE", imageUrl: "https://cdn.test/creators/x/2.jpg", linkUrl: null, title: "Colaborare decor", description: "Reel", sort: 0 },
        { id: "p2", kind: "LINK", imageUrl: null, linkUrl: "https://www.instagram.com/p/abc", title: "Unboxing", description: null, sort: 1 },
      ],
    },
    profile: { acceptsProducts: true, acceptsPaid: true, indicativeFeeCents: 120000, typicalTurnaroundDays: 10 },
  });
  const res = await call(`${V}/DETALIU`, { as: ctx.vendorUser });
  assert.equal(res.status, 200);
  const p = res.body.profile;
  assert.equal(p.displayName, "Elena Detaliu");
  assert.match(p.bio, /handmade/);
  assert.equal(p.portfolio.length, 2);
  assert.equal(p.portfolio[0].imageUrl, "https://cdn.test/creators/x/2.jpg");
  assert.equal(p.socials.length, 2);
  assert.equal(p.socials[0].url, "https://www.instagram.com/elena");
  assert.equal(p.followersDeclaredTotal, 16000);
  assert.deepEqual(p.niches.map((n) => n.value), ["home_decor"]);
  const home = p.categories.find((c) => c.value === "group:home");
  assert.deepEqual([home.kind, home.partial], ["group", true]);
  assert.ok(p.categories.some((c) => c.value === "cadouri_anime-manga" && c.kind === "category"));
  assert.ok(!p.categories.some((c) => c.value === "valoare-necunoscuta"));
  assert.deepEqual(p.collabTypes.map((c) => c.value), ["products", "paid"]);
  assert.equal(p.price.creatorFeeCents, 120000);
  assert.equal(p.price.final, false);
  assert.equal(p.typicalTurnaroundDays, 10);
});

/* ============================== separarea de afiliere ============================== */

test("catalogul nu modifică nimic: profiluri, statusuri, afiliere (doar citire)", async () => {
  seedFilterSet();
  const before = JSON.stringify({ c: fake.tables.creatorProfile, i: fake.tables.influencerProfile, e: fake.tables.creatorProfileEvent || [] });
  await call(V, { as: ctx.vendorUser });
  await call(`${V}?category=group:home&collab=paid&budgetMax=900&sort=followers`, { as: ctx.vendorUser });
  await call(`${V}/doar-lumanari`, { as: ctx.vendorUser });
  await call(`${V}/options`, { as: ctx.vendorUser });
  const afterState = JSON.stringify({ c: fake.tables.creatorProfile, i: fake.tables.influencerProfile, e: fake.tables.creatorProfileEvent || [] });
  assert.equal(afterState, before);
  // un influencer cu afilierea expirată (3 luni) rămâne în catalog: Creators e separat de afiliere
  seedCreator("afiliere-expirata", { influencer: { createdAt: new Date("2024-01-01T00:00:00Z"), collaborationEndOverride: null } });
  assert.ok(slugs(await call(`${V}?q=afiliere`, { as: ctx.vendorUser })).includes("afiliere-expirata"));
});

test("opțiunile filtrelor: nișe, platforme, categorii cu grupe, tipuri de colaborare, sortări", async () => {
  const res = await call(`${V}/options`, { as: ctx.vendorUser });
  assert.equal(res.status, 200);
  assert.ok(res.body.niches.length >= 10);
  assert.deepEqual(res.body.platforms.map((p) => p.value), ["INSTAGRAM", "TIKTOK", "FACEBOOK", "YOUTUBE"]);
  assert.deepEqual(res.body.collabTypes.map((c) => c.value), ["products", "paid"]);
  assert.ok(res.body.groups.every((g) => g.value.startsWith("group:")));
  assert.ok(res.body.categories.length > 50);
  assert.deepEqual(res.body.sorts.map((s) => s.value), ["relevance", "followers", "recent", "fee_asc"]);
});
