// Artfest Creators 2a: cereri de colaborare în schimbul produselor - fluxul REAL prin rute
// (vânzător -> influencer -> Admin), DB în memorie, auth pe header. Fără rețea: emailurile
// trec printr-un mailer simulat care doar le înregistrează (mail.sent) sau eșuează la cerere.
//
// Rulare: node --experimental-test-module-mocks --test src/routes/creatorCollaborations.routes.test.js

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

// emailurile colaborărilor: înregistrate, fără trimitere reală; mail.failFor = adrese care eșuează
const mail = { sent: [], failFor: new Set() };
mock.module("../lib/mailer.js", {
  namedExports: {
    async sendCreatorProfileStatusEmail() {
      throw new Error("nu e folosit aici");
    },
    async sendCreatorCollaborationEmail(args) {
      if (mail.failFor.has(args.to)) throw Object.assign(new Error("smtp down"), { code: "ETIMEDOUT" });
      mail.sent.push(args);
      return { messageId: `m-${mail.sent.length}` };
    },
  },
});

mock.module("../services/r2Storage.js", {
  namedExports: { buildPublicUrl: (key) => `https://cdn.test/${key}`, async uploadToR2() { throw new Error("no uploads"); } },
});

let server;
let base;
let ctx;

before(async () => {
  const vendorRoutes = (await import("./vendorCreatorCollaborationsRoutes.js")).default;
  const creatorCollabRoutes = (await import("./creatorCollaborationRoutes.js")).default;
  const creatorRoutes = (await import("./creatorRoutes.js")).default;
  const adminRoutes = (await import("./adminCreatorsRoutes.js")).default;
  const app = express();
  app.use(express.json());
  app.use("/api/creator/collaborations", creatorCollabRoutes);
  app.use("/api/creator", creatorRoutes);
  app.use("/api/admin/creators", adminRoutes);
  app.use("/api/vendor/creator-collaborations", vendorRoutes);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

const snap = (name, slug) => ({ displayName: name, slug, avatarUrl: `https://cdn.test/${slug}.jpg`, bio: "Bio aprobată suficient de lungă pentru profilul public.", niches: ["lifestyle"], socials: [] });

beforeEach(async () => {
  fake = createFakePrisma();
  mail.sent = [];
  mail.failFor = new Set();
  const [ana, dan, mia, vUser, v2User, client, admin] = fake.seed("user", [
    { email: "ana@private.test", role: "INFLUENCER", status: "ACTIVE", locked: false },
    { email: "dan@private.test", role: "INFLUENCER", status: "ACTIVE", locked: false },
    { email: "mia@private.test", role: "INFLUENCER", status: "ACTIVE", locked: false },
    { email: "shop@private.test", role: "VENDOR", status: "ACTIVE", locked: false },
    { email: "shop2@private.test", role: "VENDOR", status: "ACTIVE", locked: false },
    { email: "client@private.test", role: "USER", status: "ACTIVE", locked: false },
    { email: "adm@private.test", role: "ADMIN", status: "ACTIVE", locked: false },
  ]);
  const [anaInf, danInf, miaInf] = fake.seed(
    "influencerProfile",
    [ana, dan, mia].map((u, i) => ({ userId: u.id, displayName: `I${i}`, referralCode: `REF${i}`, commissionBps: 1000, status: "ACTIVE", anonymizedAt: null, createdAt: new Date("2026-11-01T00:00:00Z") }))
  );
  const termsStatus = await import("../services/influencerTermsStatus.js");
  const { currentVersion } = await termsStatus.getInfluencerTermsStatus(ana.id, { prisma: fake });
  fake.seed("userConsent", [ana, dan, mia].map((u) => ({ userId: u.id, document: "INFLUENCER_TERMS", version: currentVersion, givenAt: new Date("2026-11-01T00:00:00Z") })));

  const approved = { status: "APPROVED", approvedAt: new Date("2026-11-20T00:00:00Z"), acceptsProducts: true, availableForCollabs: true, onboardingCompletedAt: new Date() };
  const [anaP, danP, miaP] = fake.seed("creatorProfile", [
    { ...approved, influencerId: anaInf.id, slug: "ana", displayName: "Ana lucru", approvedSnapshot: snap("Ana Aprobată", "ana") },
    // aprobat, dar NU acceptă produse
    { ...approved, influencerId: danInf.id, slug: "dan", displayName: "Dan", approvedSnapshot: snap("Dan", "dan"), acceptsProducts: false, acceptsPaid: true },
    // niciodată aprobat
    { status: "PENDING", influencerId: miaInf.id, slug: "mia", displayName: "Mia", acceptsProducts: true },
  ]);

  const [vendor, vendor2] = fake.seed("vendor", [
    { userId: vUser.id, isActive: true, displayName: "Atelierul Lemnului", phone: "0700000000", email: "contact@private.test", address: "Str. Privată 1" },
    { userId: v2User.id, isActive: true, displayName: "Alt Magazin" },
  ]);
  const [type] = fake.seed("serviceType", [{ code: "products", name: "Produse" }]);
  const [svc, svc2, svcOff] = fake.seed("vendorService", [
    { vendorId: vendor.id, typeId: type.id, isActive: true, status: "ACTIVE", title: "Magazin" },
    { vendorId: vendor2.id, typeId: type.id, isActive: true, status: "ACTIVE", title: "Magazin 2" },
    // magazin inactiv al aceluiași vânzător
    { vendorId: vendor.id, typeId: type.id, isActive: false, status: "INACTIVE", title: "Vechi" },
  ]);
  fake.seed("serviceProfile", [{ serviceId: svc.id, displayName: "Atelierul Lemnului", slug: "atelier" }]);
  const pub = { isActive: true, isHidden: false, moderationStatus: "APPROVED", currency: "RON" };
  const [p1, p2, p3, pHidden, pPending, pOther, pOff] = fake.seed("product", [
    { ...pub, serviceId: svc.id, title: "Tablă de tocat", images: ["https://cdn.test/p1.jpg"], priceCents: 12000 },
    { ...pub, serviceId: svc.id, title: "Lingură", images: [], priceCents: 3000 },
    { ...pub, serviceId: svc.id, title: "Suport", images: ["https://cdn.test/p3.jpg"], priceCents: 5000 },
    { ...pub, serviceId: svc.id, title: "Ascuns", isHidden: true, priceCents: 1 },
    { ...pub, serviceId: svc.id, title: "Nemoderat", moderationStatus: "PENDING", priceCents: 1 },
    { ...pub, serviceId: svc2.id, title: "Al altcuiva", priceCents: 1 },
    { ...pub, serviceId: svcOff.id, title: "Din magazin inactiv", priceCents: 1 },
  ]);
  ctx = { ana, dan, mia, vUser, v2User, client, admin, anaP, danP, miaP, vendor, vendor2, p1, p2, p3, pHidden, pPending, pOther, pOff };
});

async function call(method, path, { as, body } = {}) {
  const headers = { "content-type": "application/json" };
  if (as) headers["x-test-user"] = as.id;
  const res = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const V = "/api/vendor/creator-collaborations";
const C = "/api/creator/collaborations";
const A = "/api/admin/creators/collaborations";

const inDays = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
let keyN = 0;
const form = (over = {}) => ({
  creatorSlug: "ana",
  requestKey: `key-${Date.now()}-${++keyN}`,
  productIds: [ctx.p1.id, ctx.p2.id],
  formats: ["INSTAGRAM_REEL", "INSTAGRAM_STORY"],
  brief: "Vrem un Reel care arată tabla de tocat în bucătărie, plus 2 story-uri cu link.",
  notes: "Fără muzică cu drepturi.",
  publishBy: inDays(14),
  ...over,
});

const send = (over, as = ctx.vUser) => call("POST", V, { as, body: form(over) });
const act = (who, prefix, id, action, body = {}) => call("POST", `${prefix}/${id}/${action}`, { as: who, body });
const notesFor = (user) => fake.tables.notification.filter((n) => n.userId === user.id && String(n.meta?.kind || "").startsWith("creator_collab_"));

/* ============================== fluxul complet ============================== */

test("flux complet: cerere -> clarificări -> acceptare -> produse trimise -> dovadă -> completări -> finalizare", async () => {
  const created = await send();
  assert.equal(created.status, 201, JSON.stringify(created.body));
  let c = created.body.collaboration;
  assert.deepEqual([c.status, c.statusLabel, c.version, c.compensation], ["PENDING", "Cerere trimisă", 1, "PRODUCTS"]);
  assert.deepEqual(c.products.map((p) => p.title), ["Tablă de tocat", "Lingură"]);
  assert.deepEqual([c.creator.displayName, c.store.name, c.rules.artfestCommission, c.rules.shippingPaidBy], ["Ana Aprobată", "Atelierul Lemnului", false, "VENDOR"]);

  // influencerul: notificare cu link direct
  let n = notesFor(ctx.ana);
  assert.equal(n.length, 1);
  assert.equal(n[0].link, `/influencer/creatori/colaborari/${c.id}`);
  assert.equal(n[0].meta.kind, "creator_collab_created");

  // influencerul vede cererea, fără date private ale magazinului
  const list = await call("GET", C, { as: ctx.ana });
  assert.equal(list.status, 200);
  assert.deepEqual([list.body.total, list.body.counts.pending], [1, 1]);
  const detail = await call("GET", `${C}/${c.id}`, { as: ctx.ana });
  const raw = JSON.stringify(detail.body);
  for (const secret of ["private.test", "0700000000", "Str. Privată", ctx.vUser.id, ctx.vendor.id, ctx.ana.id]) assert.ok(!raw.includes(secret), `scurgere: ${secret}`);
  assert.deepEqual(detail.body.collaboration.actions, { canAccept: true, canReject: true, canMessage: true, canSubmitContent: false, canCancel: false, canReport: true });

  // clarificare: statusul rămâne PENDING, nu se acceptă automat
  let r = await call("POST", `${C}/${c.id}/messages`, { as: ctx.ana, body: { message: "Ce dimensiune are tabla?" } });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.collaboration.status, r.body.collaboration.awaitingReplyFrom, r.body.collaboration.awaitingMe], ["PENDING", "VENDOR", false]);
  assert.equal(notesFor(ctx.vUser).at(-1).meta.kind, "creator_collab_clarification");
  assert.equal(notesFor(ctx.vUser).at(-1).link, `/vendor/influenceri/colaborari/${c.id}`);
  assert.equal(notesFor(ctx.vUser).at(-1).vendorId, ctx.vendor.id);
  r = await call("POST", `${V}/${c.id}/messages`, { as: ctx.vUser, body: { message: "40 x 25 cm." } });
  assert.deepEqual([r.body.collaboration.status, r.body.collaboration.awaitingReplyFrom], ["PENDING", "INFLUENCER"]);

  // acceptare (cu versiunea văzută)
  r = await act(ctx.ana, C, c.id, "accept", { expectedVersion: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  c = r.body.collaboration;
  assert.deepEqual([c.status, c.version, c.awaitingReplyFrom], ["ACCEPTED", 2, null]);
  assert.equal(notesFor(ctx.vUser).at(-1).meta.kind, "creator_collab_accepted");

  r = await act(ctx.vUser, V, c.id, "start", { expectedVersion: 2 });
  assert.equal(r.body.collaboration.status, "IN_PROGRESS");
  assert.equal(notesFor(ctx.ana).at(-1).meta.kind, "creator_collab_started");

  // dovada: link https obligatoriu + platformă
  r = await act(ctx.ana, C, c.id, "submit-content", { expectedVersion: 3, contentUrl: "javascript:alert(1)", contentPlatform: "INSTAGRAM" });
  assert.equal(r.status, 400);
  assert.ok(r.body.fields.contentUrl);
  r = await act(ctx.ana, C, c.id, "submit-content", { expectedVersion: 3, contentUrl: "https://www.instagram.com/reel/abc/", contentPlatform: "INSTAGRAM", contentNote: "Reel + 2 story-uri." });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.collaboration.status, r.body.collaboration.content.platformLabel], ["CONTENT_SUBMITTED", "Instagram"]);
  assert.equal(notesFor(ctx.vUser).at(-1).meta.kind, "creator_collab_content_submitted");

  // completări: motiv obligatoriu
  assert.equal((await act(ctx.vUser, V, c.id, "request-revision", { expectedVersion: 4 })).status, 400);
  r = await act(ctx.vUser, V, c.id, "request-revision", { expectedVersion: 4, reason: "Lipsește linkul din story." });
  assert.equal(r.body.collaboration.status, "IN_PROGRESS");
  assert.equal(notesFor(ctx.ana).at(-1).meta.kind, "creator_collab_revision_requested");
  r = await act(ctx.ana, C, c.id, "submit-content", { expectedVersion: 5, contentUrl: "https://www.instagram.com/reel/abc2/", contentPlatform: "INSTAGRAM" });
  r = await act(ctx.vUser, V, c.id, "complete", { expectedVersion: 6 });
  assert.equal(r.status, 200);
  c = r.body.collaboration;
  assert.equal(c.status, "COMPLETED");
  const { canReport, ...flow } = c.actions;
  assert.ok(Object.values(flow).every((v) => v === false), "închisă => fără acțiuni de flux");
  assert.equal(canReport, true, "problemele se pot raporta și după închidere (30 de zile)");
  assert.equal(notesFor(ctx.ana).at(-1).meta.kind, "creator_collab_completed");

  // istoricul: fiecare pas, cu actor și status
  const events = (await call("GET", `${V}/${c.id}`, { as: ctx.vUser })).body.collaboration.events;
  assert.deepEqual(
    events.map((e) => [e.type, e.actorLabel, e.toStatus]),
    [
      ["CREATED", "Tu", "PENDING"],
      ["CLARIFICATION", "Influencerul", null],
      ["CLARIFICATION", "Tu", null],
      ["ACCEPTED", "Influencerul", "ACCEPTED"],
      ["STARTED", "Tu", "IN_PROGRESS"],
      ["CONTENT_SUBMITTED", "Influencerul", "CONTENT_SUBMITTED"],
      ["REVISION_REQUESTED", "Tu", "IN_PROGRESS"],
      ["CONTENT_SUBMITTED", "Influencerul", "CONTENT_SUBMITTED"],
      ["COMPLETED", "Tu", "COMPLETED"],
    ]
  );
  assert.ok(events.every((e) => e.createdAt && !("actorUserId" in e)), "fără id-uri de utilizator pentru participanți");
  // fiecare eveniment a notificat o singură dată partea cealaltă
  const dedupe = fake.tables.notification.map((x) => x.dedupeKey);
  assert.equal(new Set(dedupe).size, dedupe.length);
  // nimic comercial: fără comenzi / plăți / livrări în baza simulată
  for (const table of ["order", "payment", "shipment", "invoice"]) assert.equal(fake.tables[table], undefined);
});

/* ============================== duplicate ============================== */

test("duplicate: același requestKey (dublu-clic / retry) => aceeași cerere, fără a doua notificare; altă cerere în așteptare => 409", async () => {
  const body = form();
  const [a, b] = await Promise.all([call("POST", V, { as: ctx.vUser, body }), call("POST", V, { as: ctx.vUser, body })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 201]);
  assert.equal(a.body.collaboration.id, b.body.collaboration.id);
  assert.equal(fake.tables.creatorCollaboration.length, 1);
  assert.equal(notesFor(ctx.ana).length, 1);
  const again = await call("POST", V, { as: ctx.vUser, body });
  assert.deepEqual([again.status, again.body.duplicate], [200, true]);

  const other = await send();
  assert.equal(other.status, 409);
  assert.deepEqual([other.body.error, other.body.collaborationId], ["already_pending", a.body.collaboration.id]);

  // mesaj identic trimis de două ori rapid => un singur mesaj
  const id = a.body.collaboration.id;
  await call("POST", `${C}/${id}/messages`, { as: ctx.ana, body: { message: "Întrebare" } });
  await call("POST", `${C}/${id}/messages`, { as: ctx.ana, body: { message: "Întrebare" } });
  assert.equal(fake.tables.creatorCollaborationEvent.filter((e) => e.type === "CLARIFICATION").length, 1);
});

/* ============================== validare + produse ============================== */

test("produse: doar produsele publice ale magazinelor ACTIVE proprii; selectorul le listează doar pe ele", async () => {
  for (const p of [ctx.pOther, ctx.pHidden, ctx.pPending, ctx.pOff]) {
    const r = await send({ productIds: [ctx.p1.id, p.id] });
    assert.equal(r.status, 400, p.title);
    assert.match(r.body.fields.productIds, /doar produse active/);
  }
  const picker = await call("GET", `${V}/products`, { as: ctx.vUser });
  assert.equal(picker.status, 200);
  assert.deepEqual(picker.body.items.map((p) => p.title).sort(), ["Lingură", "Suport", "Tablă de tocat"]);
  assert.equal(picker.body.items.find((p) => p.title === "Tablă de tocat").storeName, "Atelierul Lemnului");
  const search = await call("GET", `${V}/products?q=Lingur`, { as: ctx.vUser });
  assert.deepEqual(search.body.items.map((p) => p.title), ["Lingură"]);
  assert.equal(fake.tables.creatorCollaboration.length, 0);
});

test("validare pe câmpuri: produse, formate, alt format, descriere, termen", async () => {
  const cases = [
    [{ productIds: [] }, "productIds"],
    [{ productIds: Array.from({ length: 11 }, (_, i) => `p${i}`) }, "productIds"],
    [{ formats: [] }, "formats"],
    [{ formats: ["SNAPCHAT"] }, "formats"],
    [{ formats: ["OTHER"], otherFormat: "" }, "otherFormat"],
    [{ brief: "prea scurt" }, "brief"],
    [{ publishBy: inDays(-1) }, "publishBy"],
    [{ publishBy: inDays(400) }, "publishBy"],
    [{ publishBy: "2026-02-31" }, "publishBy"],
    [{ requestKey: "x" }, "requestKey"],
  ];
  for (const [over, field] of cases) {
    const r = await send(over);
    assert.equal(r.status, 400, JSON.stringify(over));
    assert.ok(r.body.fields[field], `${field}: ${JSON.stringify(r.body)}`);
  }
  const other = await send({ formats: ["OTHER"], otherFormat: "Live pe Facebook" });
  assert.equal(other.status, 201);
  assert.deepEqual(other.body.collaboration.formats, [{ value: "OTHER", label: "Live pe Facebook" }]);
});

test("instantaneul produselor: editarea / ștergerea produsului nu schimbă cererea", async () => {
  const c = (await send()).body.collaboration;
  ctx.p1.title = "Titlu schimbat";
  fake.tables.product = fake.tables.product.filter((p) => p.id !== ctx.p2.id);
  const d = await call("GET", `${C}/${c.id}`, { as: ctx.ana });
  assert.deepEqual(d.body.collaboration.products.map((p) => [p.title, p.priceCents]), [["Tablă de tocat", 12000], ["Lingură", 3000]]);
});

/* ============================== destinatari nepermiși ============================== */

test("destinatar: neaprobat / suspendat / pe pauză / indisponibil / fără produse / cont inactiv => refuzat", async () => {
  assert.equal((await send({ creatorSlug: "mia" })).status, 404);
  assert.equal((await send({ creatorSlug: "nu-exista" })).status, 404);
  const dan = await send({ creatorSlug: "dan" });
  assert.deepEqual([dan.status, dan.body.error], [409, "products_not_accepted"]);

  for (const patch of [{ suspendedAt: new Date() }, { pausedAt: new Date() }, { availableForCollabs: false }, { status: "REJECTED" }]) {
    const backup = { ...ctx.anaP };
    Object.assign(ctx.anaP, patch);
    const r = await send();
    assert.equal(r.status, 404, JSON.stringify(patch));
    Object.assign(ctx.anaP, backup);
  }
  ctx.ana.locked = true;
  assert.equal((await send()).status, 404);
  ctx.ana.locked = false;
  assert.equal(fake.tables.creatorCollaboration.length, 0);
  assert.equal(notesFor(ctx.ana).length, 0);
});

/* ============================== acces ============================== */

test("acces: doar participanții și Adminul; restul primesc 401 / 403 / 404", async () => {
  const c = (await send()).body.collaboration;
  assert.equal((await call("GET", `${V}/${c.id}`)).status, 401);
  assert.equal((await call("GET", `${V}/${c.id}`, { as: ctx.v2User })).status, 404, "alt vânzător");
  assert.equal((await call("GET", `${C}/${c.id}`, { as: ctx.dan })).status, 404, "alt influencer");
  assert.equal((await call("GET", `${V}/${c.id}`, { as: ctx.client })).status, 403, "client");
  assert.equal((await call("GET", `${C}/${c.id}`, { as: ctx.client })).status, 403);
  assert.equal((await call("GET", `${C}/${c.id}`, { as: ctx.vUser })).status, 403, "vânzătorul pe rutele influencerului");
  assert.equal((await call("GET", `${V}/${c.id}`, { as: ctx.ana })).status, 403, "influencerul pe rutele vânzătorului");
  assert.equal((await call("GET", V, { as: ctx.v2User })).body.total, 0);
  assert.equal((await call("GET", C, { as: ctx.dan })).body.total, 0);

  // influencerul nu își poate aproba cererea prin rutele vânzătorului și nici invers
  assert.equal((await act(ctx.ana, V, c.id, "complete", { expectedVersion: 1 })).status, 403);
  assert.equal((await act(ctx.vUser, C, c.id, "accept", { expectedVersion: 1 })).status, 403);
  assert.equal((await act(ctx.dan, C, c.id, "accept", { expectedVersion: 1 })).status, 404);
  assert.equal((await act(ctx.v2User, V, c.id, "cancel", { expectedVersion: 1 })).status, 404);
  // acțiuni necunoscute / setarea directă a statusului nu există
  assert.equal((await act(ctx.ana, C, c.id, "complete", { expectedVersion: 1 })).status, 404);
  assert.equal((await act(ctx.vUser, V, c.id, "accept", { expectedVersion: 1 })).status, 404);
  assert.equal((await call("POST", `${V}/${c.id}/status`, { as: ctx.vUser, body: { status: "COMPLETED", expectedVersion: 1 } })).status, 404);

  // Admin: listă + detaliu (cu id-uri), dar fără magazin nu poate trimite cereri
  const adminList = await call("GET", A, { as: ctx.admin });
  assert.equal(adminList.body.total, 1);
  const adminDetail = await call("GET", `${A}/${c.id}`, { as: ctx.admin });
  assert.equal(adminDetail.body.collaboration.vendorId, ctx.vendor.id);
  assert.equal((await call("GET", A, { as: ctx.vUser })).status, 403);
  assert.equal((await send({}, ctx.admin)).status, 403);
  assert.equal(fake.tables.creatorCollaboration.find((x) => x.id === c.id).status, "PENDING");
});

/* ============================== tranziții invalide + concurență ============================== */

test("tranziții: invalide => 409, versiune lipsă => 400, versiune veche => 409, acceptare simultană => una singură", async () => {
  const c = (await send()).body.collaboration;
  assert.equal((await act(ctx.vUser, V, c.id, "complete", { expectedVersion: 1 })).body.error, "invalid_transition");
  assert.equal((await act(ctx.vUser, V, c.id, "start", { expectedVersion: 1 })).body.error, "invalid_transition");
  assert.equal((await act(ctx.ana, C, c.id, "submit-content", { expectedVersion: 1, contentUrl: "https://x.ro/a", contentPlatform: "OTHER" })).status, 409);
  assert.equal((await act(ctx.ana, C, c.id, "cancel", { expectedVersion: 1, reason: "x" })).status, 409, "influencerul refuză, nu anulează o cerere neacceptată");
  assert.equal((await act(ctx.ana, C, c.id, "accept", {})).status, 400);
  assert.equal((await act(ctx.ana, C, c.id, "accept", { expectedVersion: 7 })).body.error, "version_conflict");

  const [x, y] = await Promise.all([act(ctx.ana, C, c.id, "accept", { expectedVersion: 1 }), act(ctx.ana, C, c.id, "accept", { expectedVersion: 1 })]);
  assert.deepEqual([x.status, y.status].sort(), [200, 409]);
  assert.equal(fake.tables.creatorCollaborationEvent.filter((e) => e.type === "ACCEPTED").length, 1);
  assert.equal(notesFor(ctx.vUser).filter((n) => n.meta.kind === "creator_collab_accepted").length, 1);
  assert.equal((await act(ctx.ana, C, c.id, "reject", { expectedVersion: 2 })).body.error, "invalid_transition");

  // după acceptare: anularea cere motiv (ambele părți)
  assert.equal((await act(ctx.ana, C, c.id, "cancel", { expectedVersion: 2 })).status, 400);
  const canceled = await act(ctx.ana, C, c.id, "cancel", { expectedVersion: 2, reason: "Nu mai am timp în decembrie." });
  assert.deepEqual([canceled.body.collaboration.status, canceled.body.collaboration.canceledByRole], ["CANCELED", "INFLUENCER"]);
  assert.equal(notesFor(ctx.vUser).at(-1).meta.kind, "creator_collab_canceled");
  assert.equal((await call("POST", `${C}/${c.id}/messages`, { as: ctx.ana, body: { message: "Salut" } })).status, 409, "închisă => fără mesaje");
});

test("refuz cu motiv opțional; retragerea de către vânzător înainte de acceptare nu cere motiv; după refuz se poate trimite o cerere nouă", async () => {
  const c = (await send()).body.collaboration;
  const r = await act(ctx.ana, C, c.id, "reject", { expectedVersion: 1 });
  assert.deepEqual([r.status, r.body.collaboration.status, r.body.collaboration.closeReason], [200, "REJECTED", null]);
  assert.equal(notesFor(ctx.vUser).at(-1).meta.kind, "creator_collab_rejected");

  const c2 = (await send()).body.collaboration;
  const w = await act(ctx.vUser, V, c2.id, "cancel", { expectedVersion: 1 });
  assert.deepEqual([w.status, w.body.collaboration.status], [200, "CANCELED"]);
  assert.equal(notesFor(ctx.ana).at(-1).meta.kind, "creator_collab_canceled");
});

test("acceptare blocată dacă profilul e suspendat sau magazinul a fost dezactivat între timp", async () => {
  const c = (await send()).body.collaboration;
  // rândurile curente (o tranzacție anulată le înlocuiește cu copii)
  const row = (table, id) => fake.tables[table].find((r) => r.id === id);
  row("vendor", ctx.vendor.id).isActive = false;
  assert.equal((await act(ctx.ana, C, c.id, "accept", { expectedVersion: 1 })).body.error, "vendor_unavailable");
  row("vendor", ctx.vendor.id).isActive = true;
  row("creatorProfile", ctx.anaP.id).suspendedAt = new Date();
  assert.equal((await act(ctx.ana, C, c.id, "accept", { expectedVersion: 1 })).body.error, "profile_unavailable");
  row("creatorProfile", ctx.anaP.id).suspendedAt = null;
  assert.equal((await act(ctx.ana, C, c.id, "accept", { expectedVersion: 1 })).status, 200);
});

test("Admin: anulare cu motiv obligatoriu; ambele părți notificate; profilul și ofertele aprobate rămân neschimbate", async () => {
  const before = JSON.stringify(fake.tables.creatorProfile);
  const c = (await send()).body.collaboration;
  assert.equal((await call("POST", `${A}/${c.id}/cancel`, { as: ctx.admin, body: { expectedVersion: 1 } })).status, 400);
  const r = await call("POST", `${A}/${c.id}/cancel`, { as: ctx.admin, body: { expectedVersion: 1, reason: "Cerere neconformă." } });
  assert.deepEqual([r.status, r.body.collaboration.status, r.body.collaboration.canceledByRole], [200, "CANCELED", "ADMIN"]);
  assert.equal(notesFor(ctx.ana).at(-1).meta.kind, "creator_collab_canceled");
  assert.equal(notesFor(ctx.vUser).at(-1).meta.kind, "creator_collab_canceled");
  assert.equal(JSON.stringify(fake.tables.creatorProfile), before);
  assert.equal(fake.tables.creatorOffer.length, 0);
});

test("filtre + paginare pe server", async () => {
  // 3 influenceri vizibili => 3 cereri (una per influencer)
  const extra = fake.seed("user", [{ email: "e1@private.test", role: "INFLUENCER", status: "ACTIVE", locked: false }, { email: "e2@private.test", role: "INFLUENCER", status: "ACTIVE", locked: false }]);
  extra.forEach((u, i) => {
    const [inf] = fake.seed("influencerProfile", [{ userId: u.id, displayName: `E${i}`, referralCode: `E${i}`, commissionBps: 0, status: "ACTIVE", anonymizedAt: null }]);
    fake.seed("creatorProfile", [{ status: "APPROVED", approvedAt: new Date(), acceptsProducts: true, availableForCollabs: true, influencerId: inf.id, slug: `e${i}`, approvedSnapshot: snap(`E${i}`, `e${i}`) }]);
  });
  const ids = [];
  for (const slug of ["ana", "e0", "e1"]) ids.push((await send({ creatorSlug: slug })).body.collaboration.id);
  await act(ctx.ana, C, ids[0], "accept", { expectedVersion: 1 });

  const p1 = await call("GET", `${V}?pageSize=2&page=1`, { as: ctx.vUser });
  const p2 = await call("GET", `${V}?pageSize=2&page=2`, { as: ctx.vUser });
  assert.deepEqual([p1.body.total, p1.body.items.length, p2.body.items.length, p1.body.pages], [3, 2, 1, 2]);
  assert.equal((await call("GET", `${V}?status=PENDING`, { as: ctx.vUser })).body.total, 2);
  assert.equal((await call("GET", `${V}?status=ACCEPTED`, { as: ctx.vUser })).body.total, 1);
  assert.equal((await call("GET", `${V}?status=open`, { as: ctx.vUser })).body.total, 3);
  assert.equal((await call("GET", `${V}?status=closed`, { as: ctx.vUser })).body.total, 0);
  assert.equal((await call("GET", `${V}?status=HACK`, { as: ctx.vUser })).status, 400);
});

/* ============================== emailuri ============================== */

const mailsTo = (user) => mail.sent.filter((m) => m.userId === user.id);

test("emailuri: câte unul pentru fiecare eveniment important, la destinatarul corect, cu link direct; fără date private", async () => {
  const c = (await send()).body.collaboration;
  let m = mailsTo(ctx.ana);
  assert.equal(m.length, 1);
  assert.deepEqual([m[0].type, m[0].to, m[0].path, m[0].storeName, m[0].creatorName], ["CREATED", "ana@private.test", `/influencer/creatori/colaborari/${c.id}`, "Atelierul Lemnului", "Ana Aprobată"]);
  assert.match(m[0].idempotencyKey, /^creator_collab_email:/);

  await call("POST", `${C}/${c.id}/messages`, { as: ctx.ana, body: { message: "Ce dimensiune are tabla?" } });
  m = mailsTo(ctx.vUser);
  assert.deepEqual([m.at(-1).type, m.at(-1).message, m.at(-1).path, m.at(-1).fromLabel], ["CLARIFICATION", "Ce dimensiune are tabla?", `/vendor/influenceri/colaborari/${c.id}`, "Ana Aprobată"]);

  await act(ctx.ana, C, c.id, "accept", { expectedVersion: 1 });
  await act(ctx.vUser, V, c.id, "start", { expectedVersion: 2 }); // doar în aplicație
  await act(ctx.ana, C, c.id, "submit-content", { expectedVersion: 3, contentUrl: "https://www.instagram.com/reel/x/", contentPlatform: "INSTAGRAM", contentNote: "Gata" });
  await act(ctx.vUser, V, c.id, "request-revision", { expectedVersion: 4, reason: "Mai adaugă linkul." }); // doar în aplicație
  await act(ctx.ana, C, c.id, "submit-content", { expectedVersion: 5, contentUrl: "https://www.instagram.com/reel/y/", contentPlatform: "INSTAGRAM" });
  await act(ctx.vUser, V, c.id, "complete", { expectedVersion: 6 });

  assert.deepEqual(mailsTo(ctx.vUser).map((x) => x.type), ["CLARIFICATION", "ACCEPTED", "CONTENT_SUBMITTED", "CONTENT_SUBMITTED"]);
  assert.deepEqual(mailsTo(ctx.ana).map((x) => x.type), ["CREATED", "COMPLETED"]);
  // notificările in-app rămân pentru toate evenimentele (inclusiv cele fără email)
  assert.deepEqual(notesFor(ctx.ana).map((x) => x.meta.kind), ["creator_collab_created", "creator_collab_started", "creator_collab_revision_requested", "creator_collab_completed"]);
  // cheile de idempotență sunt unice; niciun email nu conține date private ale celeilalte părți
  assert.equal(new Set(mail.sent.map((x) => x.idempotencyKey)).size, mail.sent.length);
  const raw = JSON.stringify(mail.sent.map(({ to, userId, idempotencyKey, ...rest }) => rest));
  for (const secret of ["private.test", "0700000000", "Str. Privată"]) assert.ok(!raw.includes(secret), `scurgere în email: ${secret}`);
  assert.ok(fake.tables.creatorCollaborationEvent.filter((e) => ["STARTED", "REVISION_REQUESTED"].includes(e.type)).every((e) => e.emailStatus === "NONE"));
  assert.ok(fake.tables.creatorCollaborationEvent.filter((e) => !["STARTED", "REVISION_REQUESTED"].includes(e.type)).every((e) => e.emailStatus === "SENT"));
});

test("emailuri: refuz și anulare (cu motiv) către cealaltă parte; anularea de către Admin => ambele părți", async () => {
  const c1 = (await send()).body.collaboration;
  await act(ctx.ana, C, c1.id, "reject", { expectedVersion: 1, reason: "Nu am timp luna asta." });
  assert.deepEqual([mailsTo(ctx.vUser).at(-1).type, mailsTo(ctx.vUser).at(-1).message], ["REJECTED", "Nu am timp luna asta."]);

  const c2 = (await send()).body.collaboration;
  await act(ctx.ana, C, c2.id, "accept", { expectedVersion: 1 });
  await act(ctx.ana, C, c2.id, "cancel", { expectedVersion: 2, reason: "Am o urgență." });
  assert.deepEqual([mailsTo(ctx.vUser).at(-1).type, mailsTo(ctx.vUser).at(-1).fromLabel], ["CANCELED", "Ana Aprobată"]);
  assert.equal(mailsTo(ctx.ana).filter((x) => x.type === "CANCELED").length, 0, "actorul nu primește email");

  const c3 = (await send()).body.collaboration;
  await call("POST", `${A}/${c3.id}/cancel`, { as: ctx.admin, body: { expectedVersion: 1, reason: "Neconformă." } });
  assert.deepEqual([mailsTo(ctx.vUser).at(-1).type, mailsTo(ctx.ana).at(-1).type, mailsTo(ctx.ana).at(-1).fromLabel], ["CANCELED", "CANCELED", "Echipa Artfest"]);
  assert.equal(mailsTo(ctx.admin).length, 0);
});

test("emailuri fără duplicate: dublu-clic, retry, acceptare simultană, conflict de versiune, mesaj repetat", async () => {
  const body = form();
  await Promise.all([call("POST", V, { as: ctx.vUser, body }), call("POST", V, { as: ctx.vUser, body })]);
  await call("POST", V, { as: ctx.vUser, body }); // retry după răspuns
  assert.equal(mailsTo(ctx.ana).length, 1);
  const id = fake.tables.creatorCollaboration[0].id;

  const [x, y] = await Promise.all([act(ctx.ana, C, id, "accept", { expectedVersion: 1 }), act(ctx.ana, C, id, "accept", { expectedVersion: 1 })]);
  assert.deepEqual([x.status, y.status].sort(), [200, 409]);
  assert.equal((await act(ctx.ana, C, id, "accept", { expectedVersion: 1 })).status, 409); // versiune veche
  assert.equal(mailsTo(ctx.vUser).filter((m) => m.type === "ACCEPTED").length, 1);

  await call("POST", `${C}/${id}/messages`, { as: ctx.ana, body: { message: "Aceeași întrebare" } });
  await call("POST", `${C}/${id}/messages`, { as: ctx.ana, body: { message: "Aceeași întrebare" } });
  assert.equal(mailsTo(ctx.vUser).filter((m) => m.type === "CLARIFICATION").length, 1);
});

test("clarificări: conversație cu mai multe mesaje; email limitat la unul la 30 min per destinatar, notificare in-app pentru fiecare", async () => {
  const c = (await send()).body.collaboration;
  for (const message of ["Prima întrebare", "A doua întrebare", "A treia întrebare"]) {
    assert.equal((await call("POST", `${C}/${c.id}/messages`, { as: ctx.ana, body: { message } })).status, 200);
  }
  assert.equal(notesFor(ctx.vUser).filter((n) => n.meta.kind === "creator_collab_clarification").length, 3);
  assert.equal(mailsTo(ctx.vUser).filter((m) => m.type === "CLARIFICATION").length, 1);
  assert.deepEqual(
    fake.tables.creatorCollaborationEvent.filter((e) => e.type === "CLARIFICATION").map((e) => [e.emailStatus, e.emailError]),
    [["SENT", null], ["NONE", "throttled"], ["NONE", "throttled"]]
  );
  // răspunsul vânzătorului = altă direcție => email către influencer
  await call("POST", `${V}/${c.id}/messages`, { as: ctx.vUser, body: { message: "Răspuns: 40 x 25 cm." } });
  assert.equal(mailsTo(ctx.ana).filter((m) => m.type === "CLARIFICATION").length, 1);
  // conversația completă e în istoric, în ordine; statusul nu se schimbă
  const detail = (await call("GET", `${V}/${c.id}`, { as: ctx.vUser })).body.collaboration;
  assert.deepEqual(detail.events.filter((e) => e.type === "CLARIFICATION").map((e) => e.message), ["Prima întrebare", "A doua întrebare", "A treia întrebare", "Răspuns: 40 x 25 cm."]);
  assert.equal(detail.status, "PENDING");
});

test("emailuri eșuate: reîncercare prin job, fără retrimitere către cine l-a primit deja", async () => {
  const { retryCreatorCollaborationEmails } = await import("../services/creators/creatorCollaborationService.js");
  mail.failFor.add("ana@private.test");
  const c = (await send()).body.collaboration;
  assert.equal(c.status, "PENDING", "eșecul emailului nu blochează cererea");
  let ev = fake.tables.creatorCollaborationEvent.find((e) => e.type === "CREATED");
  assert.deepEqual([ev.emailStatus, ev.emailAttempts, ev.emailError], ["FAILED", 1, "ETIMEDOUT"]);
  assert.equal(notesFor(ctx.ana).length, 1, "notificarea in-app există oricum");

  // anulare de Admin: vânzătorul primește, influencerul eșuează
  const later = new Date(Date.now() + 10 * 60_000);
  await call("POST", `${A}/${c.id}/cancel`, { as: ctx.admin, body: { expectedVersion: 1, reason: "Test." } });
  const cancel = fake.tables.creatorCollaborationEvent.find((e) => e.type === "CANCELED");
  assert.deepEqual([cancel.emailStatus, cancel.emailSentTo], ["FAILED", [ctx.vUser.id]]);

  mail.failFor.clear();
  await retryCreatorCollaborationEmails({ db: fake, now: later });
  ev = fake.tables.creatorCollaborationEvent.find((e) => e.type === "CREATED");
  assert.deepEqual([ev.emailStatus, ev.emailAttempts], ["SENT", 2]);
  assert.equal(fake.tables.creatorCollaborationEvent.find((e) => e.type === "CANCELED").emailStatus, "SENT");
  assert.equal(mailsTo(ctx.vUser).filter((m) => m.type === "CANCELED").length, 1, "vânzătorul nu primește din nou");
  assert.deepEqual(mailsTo(ctx.ana).map((m) => m.type), ["CREATED", "CANCELED"]);
  // a doua rulare nu mai trimite nimic
  const count = mail.sent.length;
  await retryCreatorCollaborationEmails({ db: fake, now: later });
  assert.equal(mail.sent.length, count);
});

/* ============================== probleme raportate Adminului ============================== */

let issueN = 0;
const issue = (over = {}) => ({ requestKey: `issue-${Date.now()}-${++issueN}`, category: "NO_RESPONSE", description: "Nu mai primesc niciun răspuns de o săptămână.", ...over });

test("raportare problemă: validare pe câmpuri, idempotentă, una deschisă per parte, vizibilă doar raportorului și Adminului", async () => {
  const c = (await send()).body.collaboration;
  await act(ctx.ana, C, c.id, "accept", { expectedVersion: 1 });
  const vendorNotes = notesFor(ctx.vUser).length;

  let r = await call("POST", `${C}/${c.id}/issues`, { as: ctx.ana, body: issue({ category: "CONTENT_NOT_PUBLISHED", description: "scurt" }) });
  assert.equal(r.status, 400);
  assert.ok(r.body.fields.category, "categoria vânzătorului nu e permisă influencerului");
  assert.ok(r.body.fields.description);

  const body = issue({ category: "PRODUCTS_NOT_SENT", description: "Au trecut 3 săptămâni și produsele nu au ajuns." });
  const [a, b] = await Promise.all([call("POST", `${C}/${c.id}/issues`, { as: ctx.ana, body }), call("POST", `${C}/${c.id}/issues`, { as: ctx.ana, body })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 201]);
  assert.equal(fake.tables.creatorCollaborationIssue.length, 1);
  r = a.status === 201 ? a : b;
  const mine = r.body.collaboration.issues;
  assert.deepEqual([mine.length, mine[0].status, mine[0].categoryLabel, mine[0].reporterLabel, r.body.collaboration.actions.canReport], [1, "OPEN", "Produsele nu au fost trimise", "Tu", false]);
  assert.ok(!("reporterUserId" in mine[0]));

  // a doua problemă deschisă de aceeași parte => 409
  assert.equal((await call("POST", `${C}/${c.id}/issues`, { as: ctx.ana, body: issue() })).body.error, "issue_open_issue");

  // raportul NU schimbă colaborarea și NU anunță cealaltă parte; vânzătorul nu îl vede
  const vendorView = (await call("GET", `${V}/${c.id}`, { as: ctx.vUser })).body.collaboration;
  assert.deepEqual([vendorView.status, vendorView.version, vendorView.issues.length, vendorView.actions.canReport], ["ACCEPTED", 2, 0, true]);
  assert.equal(notesFor(ctx.vUser).length, vendorNotes);
  assert.equal(mailsTo(ctx.vUser).filter((m) => m.type !== "ACCEPTED").length, 0);

  // Adminii primesc notificare cu link spre colaborare
  const adminNote = fake.tables.notification.find((n) => n.userId === ctx.admin.id && n.meta?.kind === "creator_collab_issue_reported");
  assert.equal(adminNote.link, `/admin/marketing?tab=influencers&sub=collabs&collab=${c.id}`);

  // vânzătorul își raportează propria problemă (separat)
  r = await call("POST", `${V}/${c.id}/issues`, { as: ctx.vUser, body: issue({ category: "CONTENT_NOT_PUBLISHED", description: "Termenul a trecut și nu există nicio postare." }) });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.collaboration.issues.map((i) => i.category), ["CONTENT_NOT_PUBLISHED"]);
});

test("raportare problemă: acces strict (alt vânzător / alt influencer => 404, client => 403, Adminul nu raportează)", async () => {
  const c = (await send()).body.collaboration;
  assert.equal((await call("POST", `${V}/${c.id}/issues`, { as: ctx.v2User, body: issue() })).status, 404);
  assert.equal((await call("POST", `${C}/${c.id}/issues`, { as: ctx.dan, body: issue() })).status, 404);
  assert.equal((await call("POST", `${C}/${c.id}/issues`, { as: ctx.client, body: issue() })).status, 403);
  assert.equal((await call("POST", `${V}/${c.id}/issues`, { body: issue() })).status, 401);
  assert.equal((await call("POST", `${A}/${c.id}/issues/x/resolve`, { as: ctx.vUser, body: { resolution: "x" } })).status, 403);
  assert.equal(fake.tables.creatorCollaborationIssue.length, 0);
});

test("Admin: filtrul „probleme deschise”, rezolvare cu răspuns obligatoriu, raportorul notificat; fără penalizări automate", async () => {
  const c = (await send()).body.collaboration;
  const other = (await send({ creatorSlug: "ana" })).body; // 409 already_pending - nu contează
  assert.equal(other.error, "already_pending");
  const r0 = await call("POST", `${V}/${c.id}/issues`, { as: ctx.vUser, body: issue({ category: "INAPPROPRIATE_BEHAVIOR", description: "Mesajele primite sunt jignitoare și nepotrivite." }) });
  const issueId = r0.body.collaboration.issues[0].id;

  let list = await call("GET", `${A}?issues=open`, { as: ctx.admin });
  assert.deepEqual([list.body.total, list.body.items[0].openIssues, list.body.counts.openIssues], [1, 1, 1]);
  const detail = (await call("GET", `${A}/${c.id}`, { as: ctx.admin })).body.collaboration;
  assert.deepEqual([detail.issues[0].reporterLabel, detail.issues[0].reporterUserId], ["Vânzătorul", ctx.vUser.id]);

  assert.equal((await call("POST", `${A}/${c.id}/issues/${issueId}/resolve`, { as: ctx.admin, body: {} })).status, 400);
  let r = await call("POST", `${A}/${c.id}/issues/${issueId}/resolve`, { as: ctx.admin, body: { resolution: "Am discutat cu influencerul și am închis cazul." } });
  assert.equal(r.status, 200);
  assert.equal(r.body.collaboration.issues[0].status, "RESOLVED");
  assert.equal((await call("POST", `${A}/${c.id}/issues/${issueId}/resolve`, { as: ctx.admin, body: { resolution: "din nou" } })).body.error, "issue_already_resolved");
  assert.equal((await call("POST", `${A}/${c.id}/issues/nu-exista/resolve`, { as: ctx.admin, body: { resolution: "x" } })).status, 404);

  const note = notesFor(ctx.vUser).find((n) => n.meta.kind === "creator_collab_issue_resolved");
  assert.deepEqual([note.link, note.body], [`/vendor/influenceri/colaborari/${c.id}`, "Am discutat cu influencerul și am închis cazul."]);
  // fără efecte asupra colaborării / profilului
  const row = fake.tables.creatorCollaboration.find((x) => x.id === c.id);
  assert.deepEqual([row.status, row.version], ["PENDING", 1]);
  assert.equal(fake.tables.creatorProfile.find((p) => p.id === ctx.anaP.id).suspendedAt ?? null, null);
  list = await call("GET", `${A}?issues=open`, { as: ctx.admin });
  assert.equal(list.body.total, 0);

  // după rezolvare, raportorul poate raporta din nou; vede răspunsul echipei
  const mineView = (await call("GET", `${V}/${c.id}`, { as: ctx.vUser })).body.collaboration;
  assert.deepEqual([mineView.actions.canReport, mineView.issues[0].resolution], [true, "Am discutat cu influencerul și am închis cazul."]);
});

test("raportare problemă: posibilă 30 de zile după închidere, apoi nu", async () => {
  const c = (await send()).body.collaboration;
  await act(ctx.ana, C, c.id, "reject", { expectedVersion: 1 });
  assert.equal((await call("POST", `${V}/${c.id}/issues`, { as: ctx.vUser, body: issue() })).status, 201);
  const c2 = (await send()).body.collaboration;
  await act(ctx.vUser, V, c2.id, "cancel", { expectedVersion: 1 });
  fake.tables.creatorCollaboration.find((x) => x.id === c2.id).canceledAt = new Date(Date.now() - 31 * 86_400_000);
  const r = await call("POST", `${V}/${c2.id}/issues`, { as: ctx.vUser, body: issue() });
  assert.equal(r.body.error, "issue_window_closed");
  assert.equal((await call("GET", `${V}/${c2.id}`, { as: ctx.vUser })).body.collaboration.actions.canReport, false);
});
