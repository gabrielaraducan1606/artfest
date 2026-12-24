// Artfest Creators 1c: moderarea ofertelor + vizibilitatea profilurilor aprobate în
// timpul reverificării. Fluxul REAL: rutele influencerului -> rutele Admin -> catalogul
// vânzătorilor. DB în memorie, auth pe header, email simulat (fără rețea, fără emailuri reale).
//
// Rulare: node --experimental-test-module-mocks --test src/routes/creatorOffers.moderation.test.js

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
      req.user = { sub, role: fake.tables.user.find((u) => u.id === sub)?.role };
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
    async uploadToR2({ folder, userId }) {
      return { url: `https://cdn.test/${folder}/${userId}/1.jpg` };
    },
  },
});

let server;
let base;
let ctx;

before(async () => {
  const creatorRoutes = (await import("./creatorRoutes.js")).default;
  const adminRoutes = (await import("./adminCreatorsRoutes.js")).default;
  const catalogRoutes = (await import("./vendorCreatorsCatalogRoutes.js")).default;
  const app = express();
  app.use(express.json());
  app.use("/api/creator", creatorRoutes);
  app.use("/api/admin/creators", adminRoutes);
  app.use("/api/vendor/creators", catalogRoutes);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

beforeEach(async () => {
  sentEmails.length = 0;
  fake = createFakePrisma();
  const [inf, otherInf, vendorUser, admin] = fake.seed("user", [
    { email: "ana@t.ro", role: "INFLUENCER", status: "ACTIVE", firstName: "Ana", locked: false },
    { email: "dan@t.ro", role: "INFLUENCER", status: "ACTIVE", firstName: "Dan", locked: false },
    { email: "v@t.ro", role: "VENDOR", status: "ACTIVE", locked: false },
    { email: "adm@t.ro", role: "ADMIN", status: "ACTIVE", locked: false },
  ]);
  fake.seed("influencerProfile", [
    { userId: inf.id, displayName: "Ana", referralCode: "ANA1", commissionBps: 1000, status: "ACTIVE", anonymizedAt: null, createdAt: new Date("2026-11-24T10:00:00Z") },
    { userId: otherInf.id, displayName: "Dan", referralCode: "DAN1", commissionBps: 500, status: "ACTIVE", anonymizedAt: null, createdAt: new Date("2026-11-24T10:00:00Z") },
  ]);
  fake.seed("vendor", [{ userId: vendorUser.id, isActive: true, displayName: "Magazin" }]);
  const termsStatus = await import("../services/influencerTermsStatus.js");
  const { currentVersion } = await termsStatus.getInfluencerTermsStatus(inf.id, { prisma: fake });
  fake.seed(
    "userConsent",
    [inf, otherInf].map((u) => ({ userId: u.id, document: "INFLUENCER_TERMS", version: currentVersion, givenAt: new Date("2026-11-01T00:00:00Z") }))
  );
  ctx = { inf, otherInf, vendorUser, admin };
});

async function call(method, path, { as, body } = {}) {
  const headers = { "content-type": "application/json" };
  if (as) headers["x-test-user"] = as.id;
  const res = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const C = "/api/creator";
const A = "/api/admin/creators";
const V = "/api/vendor/creators";

const OFFER = {
  title: "Reel + 3 Story-uri",
  platform: "INSTAGRAM",
  contentType: "REEL",
  deliverables: [{ type: "REEL", count: 1 }, { type: "STORY", count: 3 }],
  turnaroundDays: 7,
  type: "PAID",
  creatorFee: "350",
  conditions: "Termenul curge de la primirea produsului.",
};

const profileOf = (user) => {
  const inf = fake.tables.influencerProfile.find((p) => p.userId === user.id);
  return fake.tables.creatorProfile.find((p) => p.influencerId === inf.id);
};

/** Profil complet, trimis și aprobat de Admin => vizibil în catalog. */
async function approvedCreator(user = ctx.inf, name = "Ana Creează") {
  await call("POST", `${C}/profile`, { as: user });
  const patch = await call("PATCH", `${C}/profile`, {
    as: user,
    body: {
      displayName: name,
      bio: "Creez conținut despre decorațiuni handmade, cadouri și lifestyle de peste trei ani.",
      niches: ["lifestyle"],
      preferredCategories: ["cadouri_anime-manga"],
      avatarUrl: `https://cdn.test/creators/${user.id}/1.jpg`,
    },
  });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  assert.equal((await call("PUT", `${C}/profile/socials`, { as: user, body: { socials: [{ platform: "INSTAGRAM", url: `https://www.instagram.com/u${user.id.slice(-6)}/`, followersDeclared: 12000 }] } })).status, 200);
  assert.equal((await call("PATCH", `${C}/profile`, { as: user, body: { acceptsProducts: true, acceptsPaid: true, typicalTurnaroundDays: 7 } })).status, 200);
  assert.equal((await call("POST", `${C}/profile/submit`, { as: user })).status, 200);
  const profile = profileOf(user);
  assert.equal((await call("POST", `${A}/profiles/${profile.id}/approve`, { as: ctx.admin })).status, 200);
  sentEmails.length = 0;
  return profileOf(user);
}

const catalogOffers = async (slug) => (await call("GET", `${V}/${slug}`, { as: ctx.vendorUser })).body?.profile?.offers;
const offerAction = (profileId, offerId, action, body) => call("POST", `${A}/profiles/${profileId}/offers/${offerId}/${action}`, { as: ctx.admin, body });
const myOffer = async (id) => (await call("GET", `${C}/offers`, { as: ctx.inf })).body.items.find((o) => o.id === id);

/* ============================== oferta nouă ============================== */

test("ofertă nouă: în verificare, invizibilă pentru vânzători, în coada Adminului + notificare admin", async () => {
  const profile = await approvedCreator();
  const created = await call("POST", `${C}/offers`, { as: ctx.inf, body: OFFER });
  assert.equal(created.status, 201);
  const offer = created.body.item;
  assert.deepEqual([offer.reviewStatus, offer.approvedVersion, offer.publicState.visible], ["PENDING", null, false]);

  assert.deepEqual(await catalogOffers(profile.slug), []);
  const queue = await call("GET", `${A}/offers`, { as: ctx.admin });
  assert.deepEqual(queue.body.items.map((i) => [i.offerId, i.title, i.version, i.isUpdate]), [[offer.id, OFFER.title, 1, false]]);
  const count = await call("GET", `${A}/pending-count`, { as: ctx.admin });
  assert.deepEqual([count.body.pending, count.body.profiles, count.body.offers], [1, 0, 1]);

  const submitted = fake.tables.creatorProfileEvent.filter((e) => e.type === "OFFER_SUBMITTED");
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].emailStatus, "NONE");
  assert.equal(sentEmails.length, 0, "influencerul nu primește email la propria trimitere");
  const adminNote = fake.tables.notification.find((n) => n.userId === ctx.admin.id && n.meta?.kind === "creator_offer_submitted");
  assert.ok(adminNote, "notificare pentru Admin");
});

test("aprobare: versiunea văzută de Admin devine publică; notificare + email cu titlul ofertei", async () => {
  const profile = await approvedCreator();
  const offer = (await call("POST", `${C}/offers`, { as: ctx.inf, body: OFFER })).body.item;

  // fără versiunea văzută / cu versiune greșită => refuzat
  assert.equal((await offerAction(profile.id, offer.id, "approve", {})).status, 400);
  assert.equal((await offerAction(profile.id, offer.id, "approve", { expectedVersion: 2 })).body.error, "version_conflict");
  // ofertă a altui profil => 404
  const other = await approvedCreator(ctx.otherInf, "Dan Creator");
  assert.equal((await offerAction(other.id, offer.id, "approve", { expectedVersion: 1 })).status, 404);

  const approved = await offerAction(profile.id, offer.id, "approve", { expectedVersion: 1 });
  assert.equal(approved.status, 200);
  const adminView = approved.body.offers.find((o) => o.id === offer.id);
  assert.deepEqual([adminView.reviewStatus, adminView.approvedVersion, adminView.actions.canApprove], ["APPROVED", 1, false]);

  const offers = await catalogOffers(profile.slug);
  assert.deepEqual(offers.map((o) => [o.title, o.price.creatorFeeCents, o.price.final]), [[OFFER.title, 35000, false]]);

  assert.equal(sentEmails.length, 1);
  assert.deepEqual([sentEmails[0].kind, sentEmails[0].offerTitle, sentEmails[0].path, sentEmails[0].to], ["offer_approved", OFFER.title, "/influencer/creatori/oferte", "ana@t.ro"]);
  const note = fake.tables.notification.find((n) => n.userId === ctx.inf.id && n.meta?.kind === "creator_offer_approved");
  assert.ok(note && note.link === "/influencer/creatori/oferte" && note.body.includes(OFFER.title));
  // a doua aprobare (dublu clic) => 409, fără email dublu
  assert.equal((await offerAction(profile.id, offer.id, "approve", { expectedVersion: 1 })).status, 409);
  assert.equal(sentEmails.length, 1);
  assert.equal((await call("GET", `${A}/pending-count`, { as: ctx.admin })).body.pending, 0);
});

test("respingere (doar oferte niciodată aprobate): motiv obligatoriu, notificare, invizibilă; editarea o retrimite", async () => {
  const profile = await approvedCreator();
  const offer = (await call("POST", `${C}/offers`, { as: ctx.inf, body: OFFER })).body.item;
  assert.equal((await offerAction(profile.id, offer.id, "reject", { expectedVersion: 1 })).status, 400);
  const rejected = await offerAction(profile.id, offer.id, "reject", { expectedVersion: 1, reason: "Conținut nepotrivit pentru Artfest." });
  assert.equal(rejected.status, 200);
  assert.equal((await myOffer(offer.id)).reviewStatus, "REJECTED");
  assert.equal((await myOffer(offer.id)).reviewMessage, "Conținut nepotrivit pentru Artfest.");
  assert.deepEqual(await catalogOffers(profile.slug), []);
  assert.deepEqual([sentEmails.at(-1).kind, sentEmails.at(-1).message], ["offer_rejected", "Conținut nepotrivit pentru Artfest."]);
  assert.ok(fake.tables.notification.some((n) => n.userId === ctx.inf.id && n.meta?.kind === "creator_offer_rejected"));

  const edited = await call("PUT", `${C}/offers/${offer.id}`, { as: ctx.inf, body: { ...OFFER, title: "Pachet nou" } });
  assert.deepEqual([edited.body.item.reviewStatus, edited.body.item.version, edited.body.item.reviewMessage], ["PENDING", 2, null]);
});

/* ============================== editarea unei oferte aprobate ============================== */

test("ofertă aprobată editată: versiunea aprobată rămâne publică până la noua aprobare; cererea de modificări o păstrează", async () => {
  const profile = await approvedCreator();
  const offer = (await call("POST", `${C}/offers`, { as: ctx.inf, body: OFFER })).body.item;
  await offerAction(profile.id, offer.id, "approve", { expectedVersion: 1 });

  const edited = await call("PUT", `${C}/offers/${offer.id}`, { as: ctx.inf, body: { ...OFFER, title: "Titlu nou v2", creatorFee: "900" } });
  assert.equal(edited.status, 200);
  const mine = edited.body.item;
  assert.deepEqual([mine.reviewStatus, mine.version, mine.approvedVersion, mine.hasPendingChanges, mine.publicState.visible], ["PENDING", 2, 1, true, true]);
  assert.equal(mine.approved.title, OFFER.title, "influencerul vede și ce văd vânzătorii acum");

  // vânzătorii: tot v1 (titlu + tarif vechi)
  let pub = await catalogOffers(profile.slug);
  assert.deepEqual(pub.map((o) => [o.title, o.price.creatorFeeCents]), [[OFFER.title, 35000]]);

  // Adminul vede ambele versiuni; respingerea nu e permisă pentru o ofertă deja aprobată
  const detail = await call("GET", `${A}/profiles/${profile.id}`, { as: ctx.admin });
  const adminOffer = detail.body.offers.find((o) => o.id === offer.id);
  assert.deepEqual([adminOffer.title, adminOffer.approved.title, adminOffer.actions.canReject, adminOffer.actions.canApprove], ["Titlu nou v2", OFFER.title, false, true]);
  assert.equal((await offerAction(profile.id, offer.id, "reject", { expectedVersion: 2, reason: "Nu." })).body.error, "invalid_transition");
  assert.equal((await call("GET", `${A}/offers`, { as: ctx.admin })).body.items[0].isUpdate, true);

  const changes = await offerAction(profile.id, offer.id, "request-changes", { expectedVersion: 2, reason: "Tariful pare greșit." });
  assert.equal(changes.status, 200);
  assert.equal((await myOffer(offer.id)).reviewStatus, "CHANGES_REQUESTED");
  assert.deepEqual([sentEmails.at(-1).kind, sentEmails.at(-1).message], ["offer_changes_requested", "Tariful pare greșit."]);
  pub = await catalogOffers(profile.slug);
  assert.deepEqual(pub.map((o) => o.title), [OFFER.title], "versiunea aprobată rămâne vizibilă");

  // v3 => aprobată => devine publică; versiunile vechi rămân neschimbate (imuabile)
  await call("PUT", `${C}/offers/${offer.id}`, { as: ctx.inf, body: { ...OFFER, title: "Titlu final v3", creatorFee: "400" } });
  assert.equal((await offerAction(profile.id, offer.id, "approve", { expectedVersion: 3 })).status, 200);
  pub = await catalogOffers(profile.slug);
  assert.deepEqual(pub.map((o) => [o.title, o.price.creatorFeeCents]), [["Titlu final v3", 40000]]);
  const versions = fake.tables.creatorOfferVersion.filter((v) => v.offerId === offer.id).sort((a, b) => a.version - b.version);
  assert.deepEqual(versions.map((v) => [v.version, v.title, v.creatorFeeCents]), [[1, OFFER.title, 35000], [2, "Titlu nou v2", 90000], [3, "Titlu final v3", 40000]]);
});

test("versiune trimisă între timp: Adminul nu o poate aproba „pe nevăzute” (409)", async () => {
  const profile = await approvedCreator();
  const offer = (await call("POST", `${C}/offers`, { as: ctx.inf, body: OFFER })).body.item;
  await call("PUT", `${C}/offers/${offer.id}`, { as: ctx.inf, body: { ...OFFER, title: "Schimbat în timp ce Adminul citea" } });
  const stale = await offerAction(profile.id, offer.id, "approve", { expectedVersion: 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, "version_conflict");
  assert.deepEqual(await catalogOffers(profile.slug), []);
  assert.equal(sentEmails.length, 0);
});

test("revenirea la conținutul aprobat nu cere reverificare; editarea fără schimbări nu creează versiune", async () => {
  const profile = await approvedCreator();
  const offer = (await call("POST", `${C}/offers`, { as: ctx.inf, body: OFFER })).body.item;
  await offerAction(profile.id, offer.id, "approve", { expectedVersion: 1 });
  const same = await call("PUT", `${C}/offers/${offer.id}`, { as: ctx.inf, body: OFFER });
  assert.deepEqual([same.body.item.version, same.body.item.reviewStatus], [1, "APPROVED"]);

  await call("PUT", `${C}/offers/${offer.id}`, { as: ctx.inf, body: { ...OFFER, title: "Ciornă" } });
  const back = await call("PUT", `${C}/offers/${offer.id}`, { as: ctx.inf, body: OFFER });
  assert.deepEqual([back.body.item.version, back.body.item.reviewStatus, back.body.item.approvedVersion, back.body.item.hasPendingChanges], [3, "APPROVED", 3, false]);
  assert.equal((await call("GET", `${A}/offers`, { as: ctx.admin })).body.total, 0);
  assert.deepEqual((await catalogOffers(profile.slug)).map((o) => o.title), [OFFER.title]);
});

/* ============================== dezactivare / suspendare ============================== */

test("ofertă dezactivată de influencer sau de Admin nu mai apare; cea dezactivată de Admin nu poate fi aprobată / editată", async () => {
  const profile = await approvedCreator();
  const offer = (await call("POST", `${C}/offers`, { as: ctx.inf, body: OFFER })).body.item;
  await offerAction(profile.id, offer.id, "approve", { expectedVersion: 1 });

  await call("POST", `${C}/offers/${offer.id}/active`, { as: ctx.inf, body: { active: false } });
  assert.deepEqual(await catalogOffers(profile.slug), []);
  await call("POST", `${C}/offers/${offer.id}/active`, { as: ctx.inf, body: { active: true } });
  assert.equal((await catalogOffers(profile.slug)).length, 1, "reactivată => din nou vizibilă (rămâne aprobată)");

  await call("PUT", `${C}/offers/${offer.id}`, { as: ctx.inf, body: { ...OFFER, title: "v2" } });
  assert.equal((await call("POST", `${A}/profiles/${profile.id}/offers/${offer.id}/deactivate`, { as: ctx.admin, body: { reason: "Încalcă regulile." } })).status, 200);
  assert.deepEqual(await catalogOffers(profile.slug), []);
  assert.equal((await offerAction(profile.id, offer.id, "approve", { expectedVersion: 2 })).body.error, "invalid_transition");
  assert.equal((await call("GET", `${A}/offers`, { as: ctx.admin })).body.total, 0, "dezactivată => scoasă din coadă");
  assert.equal((await call("PUT", `${C}/offers/${offer.id}`, { as: ctx.inf, body: { ...OFFER, title: "v3" } })).body.error, "offer_disabled_by_admin");
  assert.equal((await call("POST", `${C}/offers/${offer.id}/active`, { as: ctx.inf, body: { active: true } })).status, 409);
});

test("profil suspendat => nici profilul, nici ofertele aprobate nu apar", async () => {
  const profile = await approvedCreator();
  const offer = (await call("POST", `${C}/offers`, { as: ctx.inf, body: OFFER })).body.item;
  await offerAction(profile.id, offer.id, "approve", { expectedVersion: 1 });
  await call("POST", `${A}/profiles/${profile.id}/suspend`, { as: ctx.admin, body: { reason: "Verificare." } });
  assert.equal((await call("GET", `${V}/${profile.slug}`, { as: ctx.vendorUser })).status, 404);
  assert.equal((await call("GET", V, { as: ctx.vendorUser })).body.total, 0);
});

/* ============================== drepturi de acces ============================== */

test("acces: doar Adminul moderează; influencerul nu-și poate aproba singur oferta; vânzătorul nu vede coada", async () => {
  const profile = await approvedCreator();
  const offer = (await call("POST", `${C}/offers`, { as: ctx.inf, body: OFFER })).body.item;
  for (const who of [ctx.inf, ctx.vendorUser, ctx.otherInf]) {
    assert.equal((await call("POST", `${A}/profiles/${profile.id}/offers/${offer.id}/approve`, { as: who, body: { expectedVersion: 1 } })).status, 403);
    assert.equal((await call("GET", `${A}/offers`, { as: who })).status, 403);
  }
  assert.equal((await call("POST", `${A}/profiles/${profile.id}/offers/${offer.id}/approve`, { body: { expectedVersion: 1 } })).status, 401);
  assert.equal((await offerAction(profile.id, offer.id, "publish", { expectedVersion: 1 })).status, 404);
  // alt influencer nu poate edita / dezactiva oferta
  assert.equal((await call("PUT", `${C}/offers/${offer.id}`, { as: ctx.otherInf, body: OFFER })).status, 404);
  // câmpurile de moderare trimise de influencer sunt ignorate
  const sneaky = await call("POST", `${C}/offers`, { as: ctx.inf, body: { ...OFFER, title: "Altă ofertă", reviewStatus: "APPROVED", approvedVersion: 1 } });
  assert.deepEqual([sneaky.body.item.reviewStatus, sneaky.body.item.approvedVersion], ["PENDING", null]);
  assert.equal((await catalogOffers(profile.slug)).length, 0);
});

/* ============================== compatibilitate ============================== */

test("oferte existente dinainte de moderare (valorile implicite ale migrației): PENDING, invizibile, conținut și tarif neschimbate", async () => {
  const profile = await approvedCreator();
  // exact ce lasă migrația: reviewStatus implicit PENDING, approvedVersion NULL
  const [legacy] = fake.seed("creatorOffer", [{ profileId: profile.id, isActive: true, currentVersion: 2, submittedAt: new Date("2026-11-20T00:00:00Z") }]);
  fake.seed("creatorOfferVersion", [
    { offerId: legacy.id, version: 1, title: "Vechi v1", platform: "TIKTOK", contentType: "TIKTOK_VIDEO", deliverables: [{ type: "TIKTOK_VIDEO", count: 1 }], turnaroundDays: 5, type: "PAID", creatorFeeCents: 12345, acceptsProduct: false, contentHash: "l1" },
    { offerId: legacy.id, version: 2, title: "Vechi v2", platform: "TIKTOK", contentType: "TIKTOK_VIDEO", deliverables: [{ type: "TIKTOK_VIDEO", count: 1 }], turnaroundDays: 5, type: "PAID", creatorFeeCents: 23456, acceptsProduct: false, contentHash: "l2" },
  ]);
  assert.deepEqual(await catalogOffers(profile.slug), []);
  const queue = await call("GET", `${A}/offers`, { as: ctx.admin });
  assert.deepEqual(queue.body.items.map((i) => [i.title, i.version]), [["Vechi v2", 2]]);
  assert.equal((await offerAction(profile.id, legacy.id, "approve", { expectedVersion: 2 })).status, 200);
  const pub = await catalogOffers(profile.slug);
  assert.deepEqual(pub.map((o) => [o.title, o.price.creatorFeeCents]), [["Vechi v2", 23456]]);
  assert.deepEqual(fake.tables.creatorOfferVersion.filter((v) => v.offerId === legacy.id).map((v) => v.creatorFeeCents), [12345, 23456]);
});

/* ============================== profil aprobat în reverificare ============================== */

test("profil aprobat: rămâne vizibil (versiunea aprobată) în timpul reverificării și după cererea de modificări; suspendare => ascuns", async () => {
  const profile = await approvedCreator();
  const offer = (await call("POST", `${C}/offers`, { as: ctx.inf, body: OFFER })).body.item;
  await offerAction(profile.id, offer.id, "approve", { expectedVersion: 1 });
  const page = async () => call("GET", `${V}/${profile.slug}`, { as: ctx.vendorUser });

  // modificări noi + retrimitere
  assert.equal((await call("PATCH", `${C}/profile`, { as: ctx.inf, body: { displayName: "Nume Nou Neaprobat" } })).status, 200);
  assert.equal((await call("POST", `${C}/profile/submit`, { as: ctx.inf })).status, 200);
  assert.equal(profileOf(ctx.inf).status, "PENDING");
  let res = await page();
  assert.equal(res.status, 200);
  assert.equal(res.body.profile.displayName, "Ana Creează");
  assert.equal(res.body.profile.offers.length, 1, "ofertele aprobate rămân și ele");
  assert.ok(!JSON.stringify(res.body).includes("Nume Nou Neaprobat"));
  assert.equal((await call("GET", `${C}/state`, { as: ctx.inf })).body.profile.visibility.visible, true);

  await call("POST", `${A}/profiles/${profile.id}/request-changes`, { as: ctx.admin, body: { reason: "Numele nu se potrivește." } });
  assert.equal(profileOf(ctx.inf).status, "CHANGES_REQUESTED");
  res = await page();
  assert.equal(res.body.profile.displayName, "Ana Creează");

  // după aprobare: noua versiune devine publică
  await call("POST", `${C}/profile/submit`, { as: ctx.inf });
  await call("POST", `${A}/profiles/${profile.id}/approve`, { as: ctx.admin });
  assert.equal((await page()).body.profile.displayName, "Nume Nou Neaprobat");

  await call("POST", `${A}/profiles/${profile.id}/suspend`, { as: ctx.admin, body: { reason: "Verificare." } });
  assert.equal((await page()).status, 404);
  await call("POST", `${A}/profiles/${profile.id}/unsuspend`, { as: ctx.admin });
  assert.equal((await page()).status, 200);

  // pauză / indisponibil (decizia influencerului) => ascuns
  await call("POST", `${C}/profile/pause`, { as: ctx.inf, body: { paused: true } });
  assert.equal((await page()).status, 404);
  await call("POST", `${C}/profile/pause`, { as: ctx.inf, body: { paused: false } });
  await call("PATCH", `${C}/profile`, { as: ctx.inf, body: { availableForCollabs: false } });
  assert.equal((await page()).status, 404);
  assert.equal((await call("GET", `${C}/state`, { as: ctx.inf })).body.profile.visibility.reason, "unavailable");
});

test("profil niciodată aprobat (PENDING / CHANGES_REQUESTED / REJECTED) nu apare", async () => {
  await call("POST", `${C}/profile`, { as: ctx.inf });
  await call("PATCH", `${C}/profile`, {
    as: ctx.inf,
    body: { displayName: "Ana Nouă", bio: "Creez conținut despre decorațiuni handmade, cadouri și lifestyle de peste trei ani.", niches: ["lifestyle"], preferredCategories: ["cadouri_anime-manga"], avatarUrl: `https://cdn.test/creators/${ctx.inf.id}/1.jpg` },
  });
  await call("PUT", `${C}/profile/socials`, { as: ctx.inf, body: { socials: [{ platform: "INSTAGRAM", url: "https://www.instagram.com/ana.noua/", followersDeclared: 100 }] } });
  await call("PATCH", `${C}/profile`, { as: ctx.inf, body: { acceptsProducts: true } });
  const slug = profileOf(ctx.inf).slug;
  const visible = async () => (await call("GET", `${V}/${slug}`, { as: ctx.vendorUser })).status;
  assert.equal(await visible(), 404, "DRAFT");
  await call("POST", `${C}/profile/submit`, { as: ctx.inf });
  assert.equal(await visible(), 404, "PENDING");
  await call("POST", `${A}/profiles/${profileOf(ctx.inf).id}/request-changes`, { as: ctx.admin, body: { reason: "Completează bio." } });
  assert.equal(await visible(), 404, "CHANGES_REQUESTED");
  await call("POST", `${C}/profile/submit`, { as: ctx.inf });
  await call("POST", `${A}/profiles/${profileOf(ctx.inf).id}/reject`, { as: ctx.admin, body: { reason: "Nu corespunde." } });
  assert.equal(await visible(), 404, "REJECTED");
  assert.equal((await call("GET", V, { as: ctx.vendorUser })).body.total, 0);
});
