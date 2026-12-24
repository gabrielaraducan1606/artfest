// Administrare domenii pe PostgreSQL REAL (unicitate, index parțial, lock-uri, tranzacții), cu adaptorul
// SIMULAT (zero apeluri Vercel / DNS / HTTPS) și mailerul înlocuit (orice trimitere reală aruncă).
//
// OPT-IN: rulează doar cu DOMAINS_PG_URL spre o bază LOCALĂ de test (127.0.0.1 / localhost, numele conține
// „test”), cu schema completă + migrația 20261212180000 aplicate. Altfel testele se sar.
//
//   DOMAINS_PG_URL=postgresql://postgres@127.0.0.1:55443/domains_test \
//   [DOMAINS_PRISMA_CLIENT=<director client generat>] \
//   node --experimental-test-module-mocks --test --test-concurrency=1 src/services/domains/domains.pg.test.js

import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const URL_ = process.env.DOMAINS_PG_URL || "";
const safe = (() => {
  try {
    const u = new URL(URL_);
    return ["127.0.0.1", "localhost"].includes(u.hostname) && /test/i.test(u.pathname);
  } catch {
    return false;
  }
})();

Object.assign(process.env, {
  DATABASE_URL: safe ? URL_ : "postgresql://test:test@127.0.0.1:5/x",
  DIRECT_URL: safe ? URL_ : "postgresql://test:test@127.0.0.1:5/x",
  NODE_ENV: "test",
});
for (const key of ["DOMAINS_LIVE_ENABLED", "VERCEL_API_TOKEN", "VERCEL_STORES_PROJECT_ID", "SUBSCRIPTION_ADMIN_NOTIFY_EMAIL", "RESEND_API_KEY"]) delete process.env[key];

const skip = safe ? false : "DOMAINS_PG_URL lipsește sau nu e o bază locală de test";
const DAY = 86400000;
const NOW = new Date("2027-03-01T08:00:00Z");
// simularea cere mediu local / test + bază DEV sau localhost (ca la Stripe TEST): URL-ul bazei face parte din mediu
const ENV = { STORE_BUILDER_ENABLED: "true", STORE_BUILDER_PUBLISH_ENABLED: "true", NODE_ENV: "test", DATABASE_URL: URL_ };

let db;
let S; // serviciul
let R; // domainRequests (solicitarea după plată)

before(async () => {
  if (skip) return;
  globalThis.fetch = async () => {
    throw new Error("rețea blocată în test");
  };
  const mailerUrl = new URL("../../lib/mailer.js", import.meta.url).href;
  const real = await import(mailerUrl);
  const namedExports = Object.fromEntries(
    Object.keys(real).map((k) => [k, typeof real[k] === "function" ? () => Promise.reject(new Error(`mailer real apelat: ${k}`)) : real[k]])
  );
  namedExports.sendPlanServiceEmail = async () => ({ messageId: "simulat" });
  mock.module(mailerUrl, { namedExports });

  const clientPath = process.env.DOMAINS_PRISMA_CLIENT;
  const { PrismaClient } = clientPath ? await import(pathToFileURL(`${clientPath}/index.js`).href) : await import("@prisma/client");
  db = new PrismaClient({ datasources: { db: { url: URL_ } } });
  S = await import("./domainService.js");
  R = await import("../planServices/domainRequests.js");
});

after(async () => {
  await db?.$disconnect();
});

const TABLES = [
  "VendorDomainEvent",
  "VendorAdminNote",
  "VendorDomainDocument",
  "VendorDomainCost",
  "VendorDomain",
  "IndependentStoreVersion",
  "IndependentStore",
  "PlanServiceDispatch",
  "VendorMeeting",
  "VendorDomainRequest",
  "Notification",
  "VendorSubscription",
  "SubscriptionPlan",
  "ServiceProfile",
  "VendorService",
  "ServiceType",
  "Vendor",
  "User",
];

let plans;
let admin;
let seq = 0;

beforeEach(async () => {
  if (skip) return;
  await db.$executeRawUnsafe(`TRUNCATE ${TABLES.map((t) => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE`);
  const { SUBSCRIPTION_PLAN_DEFINITIONS } = await import("../../config/subscriptionPlans.js");
  plans = {};
  for (const p of SUBSCRIPTION_PLAN_DEFINITIONS) {
    const meta = structuredClone(p.meta || {});
    // dreptul de publicare a magazinului independent (în producție vine cu o versiune nouă de termeni)
    if (p.code !== "basic") meta.capabilities = { ...(meta.capabilities || {}), ownStorefront: true };
    plans[p.code] = await db.subscriptionPlan.create({ data: { ...structuredClone(p), meta } });
  }
  await db.serviceType.create({ data: { code: "products", name: "Produse" } });
  admin = await db.user.create({ data: { email: `admin${++seq}@example.com`, passwordHash: "x", role: "ADMIN", firstName: "Admin" } });
});

async function makeVendor(name, { plan = "pro", period = "month", startedDaysAgo = 10 } = {}) {
  seq += 1;
  const user = await db.user.create({ data: { email: `${name}${seq}@example.com`, passwordHash: "x", role: "VENDOR", firstName: name } });
  const vendor = await db.vendor.create({ data: { userId: user.id, displayName: `Atelier ${name}`, isActive: true } });
  const service = await addStore(vendor.id, name);
  let row = null;
  if (plan) {
    row = await db.vendorSubscription.create({
      data: {
        vendorId: vendor.id,
        planId: plans[plan].id,
        status: "active",
        startAt: new Date(NOW.getTime() - startedDaysAgo * DAY),
        endAt: new Date(NOW.getTime() + 20 * DAY),
        stripeSubscriptionId: `sub_${seq}`,
        meta: { planCode: plan, period, lastPaidInvoiceId: `in_${seq}` },
      },
      include: { plan: true },
    });
    // fluxul existent: solicitarea se creează după plata confirmată
    await R.onSubscriptionSynced({ db, row, now: NOW });
  }
  return { user, vendor, service, row };
}

async function addStore(vendorId, name) {
  const type = await db.serviceType.findUnique({ where: { code: "products" } });
  seq += 1;
  return db.vendorService.create({
    data: { vendorId, typeId: type.id, status: "ACTIVE", isActive: true, profile: { create: { slug: `${name}-${seq}`, displayName: `Magazin ${name}` } } },
  });
}

async function publishStore(serviceId, title) {
  const site = await db.independentStore.create({ data: { serviceId, draftConfig: { title, secret: "CIORNA" } } });
  const version = await db.independentStoreVersion.create({ data: { storeId: site.id, number: 1, config: { title }, draftRevision: 1 } });
  await db.independentStore.update({ where: { id: site.id }, data: { status: "PUBLISHED", publishedVersionId: version.id, publishedAt: NOW } });
  return site;
}

const requestOf = (vendorId) => db.vendorDomainRequest.findFirst({ where: { vendorId, slot: 1 } });

function purchaseInput(ctx, hostname, extra = {}) {
  return {
    domainRequestId: ctx.requestId,
    serviceId: ctx.service.id,
    hostname,
    registrantType: "COMPANY",
    registrantName: "Atelier SRL",
    registrantTaxId: "RO12345678",
    registrantVerified: true,
    purchasedAt: "2027-02-20",
    expiresAt: "2028-02-20",
    idempotencyKey: `buy-${hostname}`,
    cost: { amount: "72,50", currency: "RON", paidAt: "2027-02-20", invoiceNumber: "ROTLD-1", invoiceBeneficiary: "Artfest SRL", paymentMethod: "company_card" },
    ...extra,
  };
}

async function vendorWithRequest(name, opts) {
  const ctx = await makeVendor(name, opts);
  ctx.requestId = (await requestOf(ctx.vendor.id))?.id || null;
  return ctx;
}

const op = { env: ENV, now: NOW };

/** Conectare simulată completă: connect -> nameservere -> 3 verificări -> CONNECTED. */
async function connectFully(domainId) {
  let r = await S.connectDomain({ db, id: domainId, adminUserId: admin.id, ...op });
  assert.equal(r.status, "AWAITING_NAMESERVERS");
  r = await S.confirmNameservers({ db, id: domainId, adminUserId: admin.id, ...op });
  assert.equal(r.status, "AWAITING_DNS");
  assert.equal((await S.checkDomain({ db, id: domainId, adminUserId: admin.id, ...op })).status, "AWAITING_SSL");
  assert.equal((await S.checkDomain({ db, id: domainId, adminUserId: admin.id, ...op })).status, "CONNECTED");
}

test("plata confirmată -> solicitare; confirmarea denumirii; achiziția -> „Achiziționat”, idempotentă la dublu click", { skip }, async () => {
  const a = await vendorWithRequest("ana");
  assert.ok(a.requestId, "solicitarea creată după plată");

  let list = await S.listDomains({ db, ...op });
  assert.equal(list.items[0].stage, "NEW");
  assert.equal(list.indicators.toContact, 1);

  await S.updateRequestStage({ db, id: a.requestId, input: { confirmedDomain: "https://www.AtelierAna.ro/" }, now: NOW });
  list = await S.listDomains({ db, ...op });
  assert.deepEqual([list.items[0].stage, list.items[0].hostname], ["CONFIRMED", "atelierana.ro"]);

  const first = await S.confirmPurchase({ db, input: purchaseInput(a, "atelierana.ro"), adminUserId: admin.id, ...op });
  const again = await S.confirmPurchase({ db, input: purchaseInput(a, "atelierana.ro"), adminUserId: admin.id, ...op });
  assert.equal(again.duplicate, true);
  assert.equal(again.domain.id, first.domain.id);
  assert.equal(await db.vendorDomain.count(), 1);
  assert.equal(await db.vendorDomainCost.count(), 1);

  const detail = await S.getDomainDetail({ db, id: first.domain.id, ...op });
  assert.equal(detail.domain.stage, "PURCHASED");
  assert.equal(detail.domain.stageLabel, "Achiziționat");
  assert.equal(detail.costs[0].amountCents, 7250);
  assert.equal(detail.domain.provider, "simulated");
  assert.ok(detail.events.some((e) => e.action === "purchase_confirmed" && e.actorUserId === admin.id));
});

test("unicitate și eligibilitate: domeniu duplicat, rezervat, magazinul altuia, plan Basic, limita Pro / Business", { skip }, async () => {
  const a = await vendorWithRequest("ana");
  const b = await vendorWithRequest("bianca");
  await S.confirmPurchase({ db, input: purchaseInput(a, "velora.ro"), adminUserId: admin.id, ...op });

  const code = async (fn) => {
    try {
      await fn();
      return "ok";
    } catch (error) {
      return error.code;
    }
  };
  assert.equal(await code(() => S.confirmPurchase({ db, input: purchaseInput(b, "VELORA.ro", { idempotencyKey: "alt" }), adminUserId: admin.id, ...op })), "domain_taken");
  assert.equal(await code(() => S.confirmPurchase({ db, input: purchaseInput(b, "artfest.ro"), ...op })), "reserved_domain");
  assert.equal(await code(() => S.confirmPurchase({ db, input: { ...purchaseInput(b, "bianca.ro"), serviceId: a.service.id }, ...op })), "invalid_store");
  assert.equal(await code(() => S.confirmPurchase({ db, input: { ...purchaseInput(a, "ana-doi.ro"), domainRequestId: null, vendorId: a.vendor.id }, ...op })), "domain_limit_reached");

  const basic = await vendorWithRequest("carmen", { plan: null });
  assert.equal(await code(() => S.confirmPurchase({ db, input: { ...purchaseInput(basic, "carmen.ro"), vendorId: basic.vendor.id }, ...op })), "plan_not_eligible");

  // Business: 3 domenii, câte unul pe magazin; al doilea domeniu pe același magazin refuzat
  const biz = await vendorWithRequest("dana", { plan: "business" });
  await S.confirmPurchase({ db, input: purchaseInput(biz, "dana1.ro"), ...op });
  assert.equal(await code(() => S.confirmPurchase({ db, input: { ...purchaseInput(biz, "dana2.ro"), domainRequestId: null, vendorId: biz.vendor.id }, ...op })), "store_has_domain");
  for (const n of [2, 3]) {
    const store = await addStore(biz.vendor.id, `dana${n}`);
    await S.confirmPurchase({ db, input: { ...purchaseInput(biz, `dana${n}.ro`), domainRequestId: null, vendorId: biz.vendor.id, serviceId: store.id }, ...op });
  }
  const fourth = await addStore(biz.vendor.id, "dana4");
  assert.equal(await code(() => S.confirmPurchase({ db, input: { ...purchaseInput(biz, "dana4.ro"), domainRequestId: null, vendorId: biz.vendor.id, serviceId: fourth.id }, ...op })), "domain_limit_reached");

  // indexul parțial din DB apără regula chiar și ocolind serviciul
  const dana1 = await db.vendorDomain.findUnique({ where: { hostname: "dana1.ro" } });
  await assert.rejects(
    db.vendorDomain.create({ data: { vendorId: biz.vendor.id, serviceId: dana1.serviceId, hostname: "ocolire.ro", registrantType: "PERSON", registrantName: "X", purchasedAt: NOW, expiresAt: NOW } }),
    (e) => e.code === "P2002"
  );
  await assert.rejects(db.$executeRawUnsafe(`UPDATE "VendorDomain" SET hostname = 'www.dana1.ro' WHERE hostname = 'dana1.ro'`), /hostname_format/);
});

test("conectare: idempotentă, serializată (clickuri multiple), MX existente cer aprobare, eroare API + reîncercare", { skip }, async () => {
  const a = await vendorWithRequest("ana");
  const { domain } = await S.confirmPurchase({ db, input: purchaseInput(a, "ana.ro"), ...op });

  // clickuri multiple simultane: exact unul rulează, celelalte primesc „operațiune în curs”
  const results = await Promise.allSettled([1, 2, 3].map(() => S.connectDomain({ db, id: domain.id, adminUserId: admin.id, ...op })));
  assert.equal(results.filter((r) => r.status === "fulfilled").length >= 1, true);
  assert.ok(results.filter((r) => r.status === "rejected").every((r) => r.reason.code === "operation_in_progress"));
  const state = (await db.vendorDomain.findUnique({ where: { id: domain.id } })).providerState;
  assert.equal(state.sim.projectDomains.length, 2, "domeniul + www adăugate o singură dată");
  assert.equal((await db.vendorDomain.findUnique({ where: { id: domain.id } })).operationLockId, null, "lock eliberat");

  await S.confirmNameservers({ db, id: domain.id, ...op });
  await S.checkDomain({ db, id: domain.id, ...op });
  const connected = await S.checkDomain({ db, id: domain.id, ...op });
  assert.equal(connected.status, "CONNECTED");
  assert.equal((await requestOf(a.vendor.id)).status, "COMPLETED");

  // domeniul nou a rămas pe nameserverele Vercel (verificarea DNS „curată”)
  assert.equal((await db.vendorDomain.findUnique({ where: { id: domain.id } })).dnsMode, "vercel_nameservers");

  // eroare API: ERROR cu mesaj în română, apoi reîncercarea reușește
  const c = await vendorWithRequest("carmen");
  const err = await S.confirmPurchase({ db, input: purchaseInput(c, "carmen.ro"), ...op });
  await S.updateDomain({ db, id: err.domain.id, input: { simulationScenario: "api_error" }, ...op });
  const failed = await S.connectDomain({ db, id: err.domain.id, ...op });
  assert.equal(failed.status, "ERROR");
  assert.match(failed.message, /reîncearcă/);
  assert.equal((await S.connectDomain({ db, id: err.domain.id, ...op })).status, "AWAITING_NAMESERVERS");

  // verificarea proprietății eșuată
  const d = await vendorWithRequest("dana");
  const v = await S.confirmPurchase({ db, input: purchaseInput(d, "dana.ro"), ...op });
  await S.updateDomain({ db, id: v.domain.id, input: { simulationScenario: "verification_failed" }, ...op });
  assert.equal((await S.connectDomain({ db, id: v.domain.id, ...op })).status, "NEEDS_VERIFICATION");
  const vd = await S.getDomainDetail({ db, id: v.domain.id, ...op });
  assert.equal(vd.instructions.verification[0].type, "TXT");
  assert.match(vd.domain.lastError, /TXT/);

  // SSL indisponibil: rămâne „Așteaptă certificatul SSL”
  const e = await vendorWithRequest("elena");
  const s = await S.confirmPurchase({ db, input: purchaseInput(e, "elena.ro"), ...op });
  await S.updateDomain({ db, id: s.domain.id, input: { simulationScenario: "ssl_unavailable" }, ...op });
  await S.connectDomain({ db, id: s.domain.id, ...op });
  await S.confirmNameservers({ db, id: s.domain.id, ...op });
  for (let i = 0; i < 3; i += 1) await S.checkDomain({ db, id: s.domain.id, ...op });
  assert.equal((await db.vendorDomain.findUnique({ where: { id: s.domain.id } })).techStatus, "AWAITING_SSL");
});

test("publicare: refuzată fără condiții; aprobată doar complet; izolare între magazine; ciornele nu ies niciodată", { skip }, async () => {
  const a = await vendorWithRequest("ana");
  const b = await vendorWithRequest("bianca");
  const da = (await S.confirmPurchase({ db, input: purchaseInput(a, "ateliermaria.ro"), ...op })).domain;
  const dbb = (await S.confirmPurchase({ db, input: purchaseInput(b, "velora.ro"), ...op })).domain;

  // neconectat + fără versiune: aprobarea refuzată, cu lista condițiilor lipsă
  await assert.rejects(S.approvePublication({ db, id: da.id, adminUserId: admin.id, ...op }), (e) => e.code === "publication_not_ready" && e.extra.checks.length === 9);

  await connectFully(da.id);
  await connectFully(dbb.id);
  await assert.rejects(S.approvePublication({ db, id: da.id, ...op }), /versiune publicată/);
  await publishStore(a.service.id, "Atelier Maria");
  await publishStore(b.service.id, "Velora");
  await S.approvePublication({ db, id: da.id, adminUserId: admin.id, ...op });

  const maria = await S.resolveStoreByHost({ db, host: "www.ateliermaria.ro", ...op });
  assert.equal(maria.state, "live");
  assert.equal(maria.store.serviceId, a.service.id);
  // versiunea PUBLICATĂ + meniul public calculat din ea (publicNavigation: fără categorii ascunse / implicit al șablonului)
  assert.deepEqual(maria.config, { title: "Atelier Maria", navigation: [] });
  assert.ok(!JSON.stringify(maria).includes("CIORNA"), "ciorna nu iese public");

  // velora.ro e conectat dar NEAPROBAT: necunoscut, nu magazinul altcuiva
  assert.deepEqual(await S.resolveStoreByHost({ db, host: "velora.ro", ...op }), { state: "unknown" });
  for (const host of ["necunoscut.ro", "artfest.ro", "", "127.0.0.1", "ateliermaria.ro.evil.com"]) {
    assert.deepEqual(await S.resolveStoreByHost({ db, host, ...op }), { state: "unknown" }, host);
  }
  const detail = await S.getDomainDetail({ db, id: da.id, ...op });
  assert.equal(detail.domain.stage, "ACTIVE");
  assert.equal((await S.getDomainDetail({ db, id: dbb.id, ...op })).domain.stage, "READY_TO_PUBLISH");

  // publicarea retrasă manual -> nimic public, domeniul rămâne conectat
  await S.revokePublication({ db, id: da.id, adminUserId: admin.id, reason: "verificare" });
  assert.equal((await S.resolveStoreByHost({ db, host: "ateliermaria.ro", ...op })).state, "unknown");
  assert.equal((await db.vendorDomain.findUnique({ where: { id: da.id } })).techStatus, "CONNECTED");
});

test("abonament expirat -> suspendat (nimic șters, fără marketplace); reactivare -> din nou live; deconectare auditată", { skip }, async () => {
  const a = await vendorWithRequest("ana");
  const { domain } = await S.confirmPurchase({ db, input: purchaseInput(a, "decorstudio.ro"), ...op });
  await connectFully(domain.id);
  await publishStore(a.service.id, "Decor Studio");
  await S.approvePublication({ db, id: domain.id, ...op });
  assert.equal((await S.resolveStoreByHost({ db, host: "decorstudio.ro", ...op })).state, "live");

  // abonamentul expiră (după grație)
  await db.vendorSubscription.update({ where: { id: a.row.id }, data: { status: "canceled", endAt: new Date(NOW.getTime() - 10 * DAY) } });
  const suspended = await S.resolveStoreByHost({ db, host: "decorstudio.ro", ...op });
  assert.deepEqual(suspended, { state: "suspended", canonicalHost: "decorstudio.ro" });
  assert.equal((await S.getDomainDetail({ db, id: domain.id, ...op })).domain.stage, "SUSPENDED");
  const kept = await db.vendorDomain.findUnique({ where: { id: domain.id } });
  assert.deepEqual([kept.techStatus, kept.registrantName, Boolean(kept.publicationApprovedAt)], ["CONNECTED", "Atelier SRL", true]);
  assert.equal(await db.independentStoreVersion.count(), 1, "versiunea păstrată");

  // reactivare
  await db.vendorSubscription.create({
    data: { vendorId: a.vendor.id, planId: plans.pro.id, status: "active", startAt: NOW, endAt: new Date(NOW.getTime() + 30 * DAY), stripeSubscriptionId: "sub_re", meta: { planCode: "pro", period: "month", lastPaidInvoiceId: "in_re" } },
  });
  assert.equal((await S.resolveStoreByHost({ db, host: "decorstudio.ro", ...op })).state, "live");

  // deconectare: confirmare prin domeniu + motiv, auditată, idempotentă
  await assert.rejects(S.disconnectDomain({ db, id: domain.id, confirmHostname: "alt.ro", reason: "test", ...op }), (e) => e.code === "confirmation_mismatch");
  const off = await S.disconnectDomain({ db, id: domain.id, adminUserId: admin.id, confirmHostname: "decorstudio.ro", reason: "furnizorul a cerut", ...op });
  assert.equal(off.status, "DISCONNECTED");
  assert.equal((await S.disconnectDomain({ db, id: domain.id, confirmHostname: "decorstudio.ro", reason: "x", ...op })).duplicate, true);
  assert.equal((await S.resolveStoreByHost({ db, host: "decorstudio.ro", ...op })).state, "unknown");
  const row = await db.vendorDomain.findUnique({ where: { id: domain.id } });
  assert.deepEqual(row.providerState.sim.projectDomains, [], "scos din proiectul comun");
  const events = await db.vendorDomainEvent.findMany({ where: { domainId: domain.id, action: "disconnected" } });
  assert.equal(events[0].actorUserId, admin.id);

  // reconectarea e posibilă (același magazin liber); nameserverele indică încă Vercel -> conectat tehnic,
  // dar publicarea NU revine automat (aprobarea a fost ștearsă la deconectare)
  assert.equal((await S.connectDomain({ db, id: domain.id, ...op })).status, "CONNECTED");
  assert.equal((await S.resolveStoreByHost({ db, host: "decorstudio.ro", ...op })).state, "unknown");
});

test("reînnoire manuală + evidență financiară + CSV: istoricul nu se suprascrie; corecțiile sunt rânduri noi", { skip }, async () => {
  const a = await vendorWithRequest("ana", { startedDaysAgo: 400 });
  const { domain } = await S.confirmPurchase({ db, input: purchaseInput(a, "ana.ro", { cost: { amount: "60", currency: "RON", paidAt: "2027-02-20", invoiceNumber: "=1+1" } }), ...op });

  const detail = await S.getDomainDetail({ db, id: domain.id, ...op });
  assert.equal(detail.renewal.status, "projected_eligible", "lunar, peste 6 luni continue -> estimat eligibil");

  await assert.rejects(S.recordRenewal({ db, id: domain.id, input: { amount: "65", newExpiresAt: "2027-12-01" }, ...op }), (e) => e.code === "invalid_dates");
  const renewal = await S.recordRenewal({ db, id: domain.id, input: { amount: "65", currency: "RON", paidAt: "2027-02-25", newExpiresAt: "2029-02-20", idempotencyKey: "ren-1" }, adminUserId: admin.id, ...op });
  assert.equal((await S.recordRenewal({ db, id: domain.id, input: { amount: "65", newExpiresAt: "2029-02-20", idempotencyKey: "ren-1" }, ...op })).duplicate, true);
  assert.equal((await db.vendorDomain.findUnique({ where: { id: domain.id } })).expiresAt.toISOString().slice(0, 10), "2029-02-20");

  const purchase = (await db.vendorDomainCost.findFirst({ where: { domainId: domain.id, kind: "PURCHASE" } }));
  await S.correctCost({ db, costId: purchase.id, input: { amount: "58,40", reason: "factura finală RoTLD" }, adminUserId: admin.id, ...op });
  await assert.rejects(S.correctCost({ db, costId: purchase.id, input: { amount: "1", reason: "a doua" }, ...op }), (e) => e.code === "already_corrected");
  assert.equal(await db.vendorDomainCost.count({ where: { domainId: domain.id } }), 3, "originalul rămâne");

  const fin = await S.financeSummary({ db, from: "2027-01-01", to: "2027-12-31", now: NOW });
  assert.deepEqual(fin.totals.period, { RON: 5840 + 6500 }, "corecția înlocuiește originalul în totaluri");
  assert.deepEqual(fin.totals.purchases, { RON: 5840 });
  assert.deepEqual(fin.totals.renewals, { RON: 6500 });
  assert.equal(fin.byVendor[0].vendorName, "Atelier ana");
  assert.equal(fin.missingDocs.length, 2);

  const csv = await S.financeCsv({ db, from: "2027-01-01", to: "2027-12-31" });
  const lines = csv.trim().split("\r\n");
  assert.equal(lines.length, 3);
  assert.ok(csv.startsWith("﻿"), "BOM UTF-8 pentru Excel");
  assert.match(lines[0], /^﻿?Data plății;Domeniu;Furnizor/);
  assert.ok(csv.includes("'=1+1"), "formula din numărul facturii neutralizată");
  assert.ok(renewal.cost.id);
});

test("documente: doar PDF/JPG/PNG după conținut, private în DB, deduplicate; statusul contabil cere document", { skip }, async () => {
  const a = await vendorWithRequest("ana");
  const { domain } = await S.confirmPurchase({ db, input: purchaseInput(a, "ana.ro"), ...op });
  const cost = await db.vendorDomainCost.findFirst({ where: { domainId: domain.id } });

  await assert.rejects(S.setDocsStatus({ db, costId: cost.id, status: "VERIFIED", ...op }), (e) => e.code === "documents_missing");
  await assert.rejects(
    S.uploadCostDocument({ db, costId: cost.id, kind: "INVOICE", file: { buffer: Buffer.from("<html><script>alert(1)</script>"), originalname: "factura.pdf" } }),
    (e) => e.code === "unsupported_file"
  );
  const pdf = Buffer.from("%PDF-1.4\n%factura RoTLD\n");
  const up = await S.uploadCostDocument({ db, costId: cost.id, kind: "INVOICE", file: { buffer: pdf, originalname: "../../factura\u0000rotld" }, adminUserId: admin.id });
  assert.equal(up.document.mimeType, "application/pdf");
  assert.equal(up.document.fileName, "facturarotld.pdf", "fără cale, fără caractere de control, extensia din conținut");
  assert.ok(!up.document.fileName.includes("/") && !up.document.fileName.includes("\u0000"));
  assert.equal((await S.uploadCostDocument({ db, costId: cost.id, kind: "INVOICE", file: { buffer: pdf, originalname: "x.pdf" } })).duplicate, true);
  assert.equal((await db.vendorDomainCost.findUnique({ where: { id: cost.id } })).docsStatus, "UPLOADED");

  const read = await S.readCostDocument({ db, documentId: up.document.id, adminUserId: admin.id });
  assert.equal(Buffer.from(read.content).toString(), pdf.toString());
  assert.ok(await db.vendorDomainEvent.findFirst({ where: { domainId: domain.id, action: "document_downloaded", actorUserId: admin.id } }));
  await S.setDocsStatus({ db, costId: cost.id, status: "VERIFIED", adminUserId: admin.id, ...op });

  // fișa nu conține niciodată conținutul documentelor
  const detail = await S.getDomainDetail({ db, id: domain.id, ...op });
  assert.ok(!JSON.stringify(detail).includes("factura RoTLD"));
});

test("expirare: notificări Admin la 30 / 15 / 7 zile și la expirare, câte o singură dată; reînnoirea le resetează", { skip }, async () => {
  const a = await vendorWithRequest("ana");
  const { domain } = await S.confirmPurchase({ db, input: purchaseInput(a, "ana.ro", { expiresAt: "2027-03-25" }), ...op });

  const at = (iso) => new Date(iso);
  await S.runDomainExpiryNotifications({ db, now: at("2027-03-01T08:00:00Z") }); // 24 zile -> 30
  await S.runDomainExpiryNotifications({ db, now: at("2027-03-02T08:00:00Z") }); // tot 30 -> nimic nou
  await S.runDomainExpiryNotifications({ db, now: at("2027-03-12T08:00:00Z") }); // 13 zile -> 15
  await S.runDomainExpiryNotifications({ db, now: at("2027-03-20T08:00:00Z") }); // 5 zile -> 7
  await S.runDomainExpiryNotifications({ db, now: at("2027-03-26T08:00:00Z") }); // expirat -> 0
  const keys = (await db.planServiceDispatch.findMany({ where: { kind: "domain_expiry" }, orderBy: { createdAt: "asc" } })).map((d) => d.key.split(":").at(-1));
  assert.deepEqual(keys, ["30", "15", "7", "0"]);
  const notes = await db.notification.findMany({ where: { userId: admin.id, link: { startsWith: "/admin/domains" } } });
  assert.equal(notes.length, 4);
  assert.ok(notes.some((n) => /expirat/i.test(n.title)));

  await S.recordRenewal({ db, id: domain.id, input: { amount: "60", newExpiresAt: "2028-03-25" }, ...op });
  await S.runDomainExpiryNotifications({ db, now: at("2028-03-01T08:00:00Z") });
  assert.equal(await db.planServiceDispatch.count({ where: { kind: "domain_expiry" } }), 5, "noua dată = notificări noi");
});

test("producție: un domeniu verificat în simulare nu e public, nu se poate reconecta; domeniile noi sunt „vercel” și rămân blocate", { skip }, async () => {
  const PROD = { ...ENV, NODE_ENV: "production" }; // fără DOMAINS_LIVE_ENABLED / token: integrare neconfigurată
  const a = await vendorWithRequest("ana");
  const { domain } = await S.confirmPurchase({ db, input: purchaseInput(a, "simulat.ro"), ...op });
  await connectFully(domain.id);
  await publishStore(a.service.id, "Simulat");
  await S.approvePublication({ db, id: domain.id, ...op });
  assert.equal((await S.resolveStoreByHost({ db, host: "simulat.ro", ...op })).state, "live", "local: simularea e completă");

  // același rând citit „pe producție”
  assert.deepEqual(await S.resolveStoreByHost({ db, host: "simulat.ro", env: PROD, now: NOW }), { state: "unknown" });
  const detail = await S.getDomainDetail({ db, id: domain.id, env: PROD, now: NOW });
  assert.equal(detail.publication.live, false);
  assert.notEqual(detail.domain.stage, "ACTIVE");
  for (const fn of [S.checkDomain, S.connectDomain]) {
    await assert.rejects(fn({ db, id: domain.id, env: PROD, now: NOW }), (e) => e.code === "simulation_not_allowed" || e.code === "operation_in_progress" || e.code === "already_connected");
  }
  await assert.rejects(S.updateDomain({ db, id: domain.id, input: { simulationScenario: "success" }, env: PROD, now: NOW }), (e) => e.code === "simulation_not_allowed");

  // achiziție nouă pe producție fără integrare: înregistrată ca „vercel”, conectarea refuzată, nimic simulat
  const b = await vendorWithRequest("bianca");
  const real = (await S.confirmPurchase({ db, input: purchaseInput(b, "real.ro"), env: PROD, now: NOW })).domain;
  const row = await db.vendorDomain.findUnique({ where: { id: real.id } });
  assert.deepEqual([row.provider, row.providerState?.sim], ["vercel", undefined]);
  await assert.rejects(S.connectDomain({ db, id: real.id, env: PROD, now: NOW }), (e) => e.code === "infra_not_configured");
  assert.equal((await db.vendorDomain.findUnique({ where: { id: real.id } })).techStatus, "PURCHASED");
});

test("domeniu cu MX/TXT: furnizorul DNS actual se păstrează automat; A + CNAME de copiat; nameserverele refuzate fără excepții", { skip }, async () => {
  const b = await vendorWithRequest("bianca");
  const { domain } = await S.confirmPurchase({ db, input: purchaseInput(b, "bianca.ro"), ...op });
  await S.updateDomain({ db, id: domain.id, input: { simulationScenario: "existing_records" }, ...op });

  const r = await S.connectDomain({ db, id: domain.id, adminUserId: admin.id, ...op });
  assert.deepEqual([r.status, r.dnsMode, r.dnsModeSwitched], ["AWAITING_DNS", "external_records", true]);
  const d = await S.getDomainDetail({ db, id: domain.id, ...op });
  assert.equal(d.instructions.dnsCheck.status, "services");
  assert.equal(d.instructions.dnsCheck.nameserversAllowed, false);
  assert.deepEqual(d.instructions.records.map((x) => `${x.type} ${x.name}`), ["A @", "CNAME www"]);
  assert.deepEqual(d.instructions.preserve.map((x) => x.type), ["MX", "TXT"], "MX / TXT afișate ca neatinse");
  assert.ok(d.events.some((e) => e.action === "dns_mode_switched" && e.actorUserId === admin.id));

  // nicio cale spre schimbarea nameserverelor: nici modul, nici „Am configurat nameserverele”
  await assert.rejects(S.updateDomain({ db, id: domain.id, input: { dnsMode: "vercel_nameservers" }, ...op }), (e) => e.code === "nameservers_not_allowed");
  await assert.rejects(S.confirmNameservers({ db, id: domain.id, ...op }), (e) => e.code === "wrong_dns_mode");

  // verificarea efectivă: înregistrările adăugate -> DNS corect -> SSL -> conectat; MX / TXT nu au fost atinse
  assert.equal((await S.checkDomain({ db, id: domain.id, ...op })).status, "AWAITING_SSL");
  assert.equal((await S.checkDomain({ db, id: domain.id, ...op })).status, "CONNECTED");
  const row = await db.vendorDomain.findUnique({ where: { id: domain.id } });
  assert.equal(row.existingRecords.records.mx[0].exchange, "mx.furnizor-email.ro");
  assert.equal(row.nameserversConfirmedAt, null);
});

test("site existent, eroare DNS, situație neclară: furnizorul DNS actual; neclarul nu devine „liber”; schimbare apărută pe parcurs", { skip }, async () => {
  const c = await vendorWithRequest("carmen");
  const site = (await S.confirmPurchase({ db, input: purchaseInput(c, "carmen.ro"), ...op })).domain;
  await S.updateDomain({ db, id: site.id, input: { simulationScenario: "existing_site" }, ...op });
  assert.equal((await S.connectDomain({ db, id: site.id, ...op })).dnsMode, "external_records");
  const sd = await S.getDomainDetail({ db, id: site.id, ...op });
  assert.deepEqual(sd.instructions.conflicts.map((x) => `${x.type} ${x.name} ${x.current}`), ["A @ 192.0.2.10", "CNAME www site-vechi.example.net"]);
  assert.ok(sd.instructions.steps.some((t) => /site-ul vechi/.test(t)));

  const e = await vendorWithRequest("elena");
  const err = (await S.confirmPurchase({ db, input: purchaseInput(e, "elena.ro"), ...op })).domain;
  await S.updateDomain({ db, id: err.id, input: { simulationScenario: "dns_error" }, ...op });
  const r = await S.connectDomain({ db, id: err.id, ...op });
  assert.equal(r.dnsMode, "external_records");
  const ed = await S.getDomainDetail({ db, id: err.id, ...op });
  assert.equal(ed.instructions.dnsCheck.status, "unknown");
  assert.match(ed.instructions.dnsCheck.reasons[0], /Nu presupunem/);
  await assert.rejects(S.updateDomain({ db, id: err.id, input: { dnsMode: "vercel_nameservers" }, ...op }), (x) => x.code === "nameservers_not_allowed");

  // domeniu „curat” la conectare, dar cu MX apărut înainte de „Am configurat nameserverele”: refuz + comutare
  const f = await vendorWithRequest("flavia");
  const late = (await S.confirmPurchase({ db, input: purchaseInput(f, "flavia.ro"), ...op })).domain;
  assert.equal((await S.connectDomain({ db, id: late.id, ...op })).status, "AWAITING_NAMESERVERS");
  await S.updateDomain({ db, id: late.id, input: { simulationScenario: "existing_records" }, ...op });
  await assert.rejects(S.confirmNameservers({ db, id: late.id, adminUserId: admin.id, ...op }), (x) => x.code === "nameservers_not_allowed");
  const after = await db.vendorDomain.findUnique({ where: { id: late.id } });
  assert.deepEqual([after.dnsMode, after.nameserversConfirmedAt], ["external_records", null]);

  // configurare incompletă cu furnizorul actual: rămâne „Așteaptă DNS”, fără să fie considerat conectat
  const g = await vendorWithRequest("gina");
  const inc = (await S.confirmPurchase({ db, input: purchaseInput(g, "gina.ro", { dnsMode: "external_records" }), ...op })).domain;
  await S.updateDomain({ db, id: inc.id, input: { simulationScenario: "dns_incomplete" }, ...op });
  await S.connectDomain({ db, id: inc.id, ...op });
  for (let i = 0; i < 3; i += 1) assert.equal((await S.checkDomain({ db, id: inc.id, ...op })).status, "AWAITING_DNS");
});

test("izolarea simulării pe baza de date: bază de producție / necunoscută = fără simulare, fără publicare, fără servire", { skip }, async () => {
  const a = await vendorWithRequest("ana");
  const { domain } = await S.confirmPurchase({ db, input: purchaseInput(a, "izolat.ro"), ...op });
  await connectFully(domain.id);
  await publishStore(a.service.id, "Izolat");
  await S.approvePublication({ db, id: domain.id, ...op });
  assert.equal((await S.resolveStoreByHost({ db, host: "izolat.ro", ...op })).state, "live");

  const PRODDB = "postgresql://u:p@ep-green-star-abc123-pooler.c-3.us-east-1.aws.neon.tech/neondb";
  for (const [why, env] of [
    ["NODE_ENV development, bază de producție", { ...ENV, NODE_ENV: "development", DATABASE_URL: PRODDB }],
    ["bază necunoscută", { ...ENV, NODE_ENV: "development", DATABASE_URL: "postgresql://u:p@db.necunoscut.example.com/app" }],
    ["server publicat", { ...ENV, NODE_ENV: "development", RENDER: "true" }],
  ]) {
    assert.deepEqual(await S.resolveStoreByHost({ db, host: "izolat.ro", env, now: NOW }), { state: "unknown" }, why);
    assert.equal((await S.getDomainDetail({ db, id: domain.id, env, now: NOW })).publication.live, false, why);
    assert.equal((await S.getDomainDetail({ db, id: domain.id, env, now: NOW })).domain.simulation, null, why);
    await assert.rejects(S.checkDomain({ db, id: domain.id, env, now: NOW }), (e) => e.code === "simulation_not_allowed", why);
    await assert.rejects(S.updateDomain({ db, id: domain.id, input: { simulationScenario: "success" }, env, now: NOW }), (e) => e.code === "simulation_not_allowed", why);
  }
  const b = await vendorWithRequest("bianca");
  const env = { ...ENV, NODE_ENV: "development", DATABASE_URL: PRODDB };
  const real = (await S.confirmPurchase({ db, input: purchaseInput(b, "realprod.ro"), env, now: NOW })).domain;
  assert.equal((await db.vendorDomain.findUnique({ where: { id: real.id } })).provider, "vercel");
  await assert.rejects(S.connectDomain({ db, id: real.id, env, now: NOW }), (e) => e.code === "infra_not_configured");
});

test("„Adaugă domeniu”: Pro 1 / Business 3, câte unul pe magazin, fără duplicate, notițe în notițele furnizorului, serializat", { skip }, async () => {
  const { addDomainRequestByAdmin, searchVendorsForDomainRequest } = R;
  const code = async (fn) => {
    try {
      await fn();
      return "ok";
    } catch (error) {
      return error.code;
    }
  };

  // Pro: solicitarea automată de după plată ocupă singurul loc
  const pro = await vendorWithRequest("ana");
  let found = (await searchVendorsForDomainRequest({ db, q: "ana", now: NOW })).items.find((v) => v.id === pro.vendor.id);
  assert.deepEqual([found.plan.code, found.max, found.used, found.available], ["pro", 1, 1, 0]);
  const proStore2 = await addStore(pro.vendor.id, "ana2");
  assert.equal(await code(() => addDomainRequestByAdmin({ db, vendorId: pro.vendor.id, serviceId: proStore2.id, requireStore: true, now: NOW })), "domain_limit_reached");

  // anulată => locul se eliberează; magazinul ținut de solicitarea anulată poate fi folosit din nou
  await db.vendorDomainRequest.update({ where: { id: pro.requestId }, data: { status: "CANCELLED", cancelledAt: NOW } });
  const again = await addDomainRequestByAdmin({ db, vendorId: pro.vendor.id, serviceId: pro.service.id, preferredDomain: "https://www.Ana-Noua.ro/", notes: "Discutat la telefon", adminUserId: admin.id, requireStore: true, now: NOW });
  assert.deepEqual([again.slot, again.preferredDomain, again.source, again.serviceId], [2, "ana-noua.ro", "admin", pro.service.id]);
  const note = await db.vendorAdminNote.findFirst({ where: { vendorId: pro.vendor.id } });
  assert.equal(note.body, "Solicitare domeniu 2 (ana-noua.ro): Discutat la telefon");
  assert.equal(note.authorUserId, admin.id);

  // Basic / fără abonament
  const basic = await vendorWithRequest("carmen", { plan: null });
  assert.equal(await code(() => addDomainRequestByAdmin({ db, vendorId: basic.vendor.id, serviceId: basic.service.id, requireStore: true, now: NOW })), "plan_not_eligible");

  // Business: al 2-lea și al 3-lea magazin; magazin ocupat, domeniu duplicat, rezervat, al 4-lea
  const biz = await vendorWithRequest("dana", { plan: "business" });
  const s2 = await addStore(biz.vendor.id, "dana2");
  const s3 = await addStore(biz.vendor.id, "dana3");
  const s4 = await addStore(biz.vendor.id, "dana4");
  assert.equal(await code(() => addDomainRequestByAdmin({ db, vendorId: biz.vendor.id, serviceId: biz.service.id, requireStore: true, now: NOW })), "store_has_domain");
  assert.equal(await code(() => addDomainRequestByAdmin({ db, vendorId: biz.vendor.id, serviceId: s2.id, preferredDomain: "ana-noua.ro", requireStore: true, now: NOW })), "domain_already_requested");
  assert.equal(await code(() => addDomainRequestByAdmin({ db, vendorId: biz.vendor.id, serviceId: s2.id, preferredDomain: "artfest.ro", requireStore: true, now: NOW })), "reserved_domain");
  assert.equal(await code(() => addDomainRequestByAdmin({ db, vendorId: biz.vendor.id, serviceId: pro.service.id, requireStore: true, now: NOW })), "invalid_store");
  assert.equal(await code(() => addDomainRequestByAdmin({ db, vendorId: biz.vendor.id, requireStore: true, now: NOW })), "store_required");

  // dublu click / două ferestre: exact o solicitare trece pentru ultimul loc
  await addDomainRequestByAdmin({ db, vendorId: biz.vendor.id, serviceId: s2.id, preferredDomain: "dana2.ro", requireStore: true, now: NOW });
  const parallel = await Promise.allSettled([s3.id, s4.id].map((sid) => addDomainRequestByAdmin({ db, vendorId: biz.vendor.id, serviceId: sid, requireStore: true, now: NOW })));
  assert.equal(parallel.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(parallel.find((x) => x.status === "rejected").reason.code, "domain_limit_reached");
  found = (await searchVendorsForDomainRequest({ db, q: "dana", now: NOW })).items[0];
  assert.deepEqual([found.max, found.used, found.available], [3, 3, 0]);

  // același flux: solicitarea manuală apare în „Administrare domenii” ca „Solicitare nouă”
  const list = await S.listDomains({ db, ...op });
  const item = list.items.find((x) => x.kind === "request" && x.hostname === "dana2.ro");
  assert.equal(item.stage, "NEW");

  // solicitarea automată după plată rămâne una singură (nu dublează una manuală)
  await R.onSubscriptionSynced({ db, row: biz.row, now: NOW });
  assert.equal(await db.vendorDomainRequest.count({ where: { vendorId: biz.vendor.id, status: { not: "CANCELLED" } } }), 3);
});

test("publicare de test locală: fără ownStorefront în plan și fără variabila de publicare — Store Builder -> domeniu -> Admin -> Storefront", { skip }, async () => {
  const SB = await import("../storeBuilder/independentStoreService.js");
  // planurile ca pe DEV: FĂRĂ meta.capabilities.ownStorefront (nimic nu se scrie în planuri de către cod)
  for (const p of Object.values(plans)) await db.subscriptionPlan.update({ where: { id: p.id }, data: { meta: { ...(p.meta || {}), capabilities: {} } } });
  const planMetaBefore = JSON.stringify((await db.subscriptionPlan.findMany({ orderBy: { code: "asc" } })).map((p) => p.meta));
  const LOCAL = { STORE_BUILDER_ENABLED: "true", NODE_ENV: "development", DATABASE_URL: URL_ }; // fără STORE_BUILDER_PUBLISH_ENABLED
  const lop = { env: LOCAL, now: NOW };

  // 1. abonament Pro activ (după plata Stripe TEST: solicitarea de domeniu e creată automat)
  const a = await vendorWithRequest("ana");
  // 2-3. Store Builder: configurare + publicarea versiunii (test local)
  const access = await SB.storeBuilderAccess(a.vendor.id, { db, ...lop });
  assert.deepEqual([access.canPublish, access.publishTestMode], [true, true]);
  const created = await SB.createStore({ vendorId: a.vendor.id, serviceId: a.service.id, templateKey: "elegant", db });
  const published = await SB.publishDraft({ vendorId: a.vendor.id, serviceId: a.service.id, revision: created.site.draftRevision, userId: a.user.id, db, ...lop });
  assert.equal(published.site.status, "PUBLISHED");

  // 4-7. Admin: confirmare domeniu, achiziție simulată, conectare, DNS + SSL
  await S.updateRequestStage({ db, id: a.requestId, input: { confirmedDomain: "atelierana.ro" }, now: NOW });
  const { domain } = await S.confirmPurchase({ db, input: purchaseInput(a, "atelierana.ro"), adminUserId: admin.id, ...lop });
  let r = await S.connectDomain({ db, id: domain.id, adminUserId: admin.id, ...lop });
  assert.equal(r.status, "AWAITING_NAMESERVERS");
  assert.equal((await S.confirmNameservers({ db, id: domain.id, adminUserId: admin.id, ...lop })).status, "AWAITING_DNS");
  assert.equal((await S.checkDomain({ db, id: domain.id, ...lop })).status, "AWAITING_SSL");
  assert.equal((await S.checkDomain({ db, id: domain.id, ...lop })).status, "CONNECTED");
  const before = await S.getDomainDetail({ db, id: domain.id, ...lop });
  assert.deepEqual(before.publication.checks.filter((c) => !c.ok).map((c) => c.key), ["approval"], "lipsește doar aprobarea Admin");
  assert.equal(await S.resolveStoreByHost({ db, host: "atelierana.ro", ...lop }).then((x) => x.state), "unknown", "neaprobat: nu se servește");

  // 8-9. aprobare -> ruta Storefront servește versiunea publicată (niciodată ciorna)
  await S.approvePublication({ db, id: domain.id, adminUserId: admin.id, ...lop });
  const live = await S.resolveStoreByHost({ db, host: "www.atelierana.ro", ...lop });
  assert.equal(live.state, "live");
  assert.equal(live.version, 1);

  // dezactivare explicită: respectată imediat, inclusiv pe local
  const off = { ...LOCAL, STORE_BUILDER_PUBLISH_ENABLED: "false" };
  assert.notEqual((await S.resolveStoreByHost({ db, host: "atelierana.ro", env: off, now: NOW })).state, "live");
  assert.equal((await SB.storeBuilderAccess(a.vendor.id, { db, env: off, now: NOW })).publishBlockedReason, "not_launched");
  assert.equal((await S.getDomainDetail({ db, id: domain.id, env: off, now: NOW })).publication.live, false);

  // bază de producție / necunoscută / producție (chiar cu =true): fără drept nou, domeniul simulat nu se servește
  for (const env of [
    { ...LOCAL, DATABASE_URL: "postgresql://u:p@ep-green-star-abc-pooler.c-3.us-east-1.aws.neon.tech/neondb" },
    { ...LOCAL, DATABASE_URL: "postgresql://u:p@db.necunoscut.example.com/app", STORE_BUILDER_PUBLISH_ENABLED: "true" },
    { ...LOCAL, NODE_ENV: "production", STORE_BUILDER_PUBLISH_ENABLED: "true" },
  ]) {
    assert.equal((await SB.storeBuilderAccess(a.vendor.id, { db, env, now: NOW })).canPublish, false);
    assert.deepEqual(await S.resolveStoreByHost({ db, host: "atelierana.ro", env, now: NOW }), { state: "unknown" }, "domeniu simulat: niciodată servit real");
    assert.equal((await SB.resolvePublicStore(a.service.id, { db, env, now: NOW })).state, env.STORE_BUILDER_PUBLISH_ENABLED === "true" ? "suspended" : "unavailable");
  }

  // suspendarea și reactivarea magazinului
  await db.vendorService.update({ where: { id: a.service.id }, data: { isActive: false } });
  assert.notEqual((await S.resolveStoreByHost({ db, host: "atelierana.ro", ...lop })).state, "live");
  await db.vendorService.update({ where: { id: a.service.id }, data: { isActive: true } });
  assert.equal((await S.resolveStoreByHost({ db, host: "atelierana.ro", ...lop })).state, "live");
  // retragerea publicării de către Admin și reaprobarea
  await S.revokePublication({ db, id: domain.id, adminUserId: admin.id, reason: "verificare" });
  assert.notEqual((await S.resolveStoreByHost({ db, host: "atelierana.ro", ...lop })).state, "live");
  await S.approvePublication({ db, id: domain.id, adminUserId: admin.id, ...lop });
  assert.equal((await S.resolveStoreByHost({ db, host: "atelierana.ro", ...lop })).state, "live");

  // perioada de grație: încă publicat; după grație: suspendat (fără ștergeri), revine cu abonamentul
  await db.vendorSubscription.update({ where: { id: a.row.id }, data: { endAt: new Date(NOW.getTime() - DAY) } });
  assert.equal((await SB.storeBuilderAccess(a.vendor.id, { db, ...lop })).inGrace, true);
  assert.equal((await S.resolveStoreByHost({ db, host: "atelierana.ro", ...lop })).state, "live");
  await db.vendorSubscription.update({ where: { id: a.row.id }, data: { endAt: new Date(NOW.getTime() - 10 * DAY), status: "canceled" } });
  assert.equal((await SB.storeBuilderAccess(a.vendor.id, { db, ...lop })).publishBlockedReason, "plan_required");
  assert.notEqual((await S.resolveStoreByHost({ db, host: "atelierana.ro", ...lop })).state, "live");
  await db.vendorSubscription.update({ where: { id: a.row.id }, data: { endAt: new Date(NOW.getTime() + 20 * DAY), status: "active" } });
  assert.equal((await S.resolveStoreByHost({ db, host: "atelierana.ro", ...lop })).state, "live");

  // Business: la fel; Basic: niciodată
  const biz = await vendorWithRequest("dana", { plan: "business" });
  assert.equal((await SB.storeBuilderAccess(biz.vendor.id, { db, ...lop })).canPublish, true);
  const basic = await vendorWithRequest("carmen", { plan: null });
  await SB.createStore({ vendorId: basic.vendor.id, serviceId: basic.service.id, templateKey: "elegant", db });
  await assert.rejects(SB.publishDraft({ vendorId: basic.vendor.id, serviceId: basic.service.id, revision: 1, db, ...lop }), (e) => e.code === "plan_required");

  // planurile din baza de date nu au fost modificate de cod
  assert.equal(JSON.stringify((await db.subscriptionPlan.findMany({ orderBy: { code: "asc" } })).map((p) => p.meta)), planMetaBefore);
});
