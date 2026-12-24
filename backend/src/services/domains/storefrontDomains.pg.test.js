// src/services/domains/storefrontDomains.pg.test.js
//
// Lansarea domeniilor proprii pe PostgreSQL REAL (opt-in, același mediu ca domains.pg.test.js; fixture-uri copiate,
// fișierul acela aparține altei sesiuni): domenii necunoscute / neaprobate / expirate / suspendate / reactivate,
// alegerea magazinului păstrat la downgrade, „Am deja un domeniu”, robots / SEO doar pentru magazinul propriu.
//   DOMAINS_PG_URL=postgresql://postgres@127.0.0.1:55433/cod_test npm run test:backend:file -- src/services/domains/storefrontDomains.pg.test.js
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
async function connectFully(domainId) {
  let r = await S.connectDomain({ db, id: domainId, adminUserId: admin.id, ...op });
  assert.equal(r.status, "AWAITING_NAMESERVERS");
  r = await S.confirmNameservers({ db, id: domainId, adminUserId: admin.id, ...op });
  assert.equal(r.status, "AWAITING_DNS");
  assert.equal((await S.checkDomain({ db, id: domainId, adminUserId: admin.id, ...op })).status, "AWAITING_SSL");
  assert.equal((await S.checkDomain({ db, id: domainId, adminUserId: admin.id, ...op })).status, "CONNECTED");
}

const ENV_PROD_LIKE = { ...ENV }; // simularea e permisă local (NODE_ENV=test, bază localhost)

async function liveDomain(ctx, hostname, title, { approve = true, request = true } = {}) {
  const input = request ? purchaseInput(ctx, hostname) : { ...purchaseInput(ctx, hostname), domainRequestId: null, vendorId: ctx.vendor.id };
  const d = (await S.confirmPurchase({ db, input, adminUserId: admin.id, ...op })).domain;
  await connectFully(d.id);
  if (!(await db.independentStore.findUnique({ where: { serviceId: input.serviceId } }))) await publishStore(input.serviceId, title);
  if (approve) await S.approvePublication({ db, id: d.id, adminUserId: admin.id, ...op });
  return d;
}

test("necunoscut / neaprobat / expirat => unknown; nicio adresă nu servește magazinul altuia; robots/SEO doar ale magazinului", { skip }, async () => {
  const a = await vendorWithRequest("ana");
  const b = await vendorWithRequest("bianca");
  await liveDomain(a, "atelierana.ro", "Ana");
  const db2 = await liveDomain(b, "bianca.ro", "Bianca", { approve: false });

  assert.equal((await S.resolveStoreByHost({ db, host: "atelierana.ro", ...op })).store.serviceId, a.service.id);
  for (const host of ["bianca.ro", "necunoscut.ro", "atelierana.ro.evil.com", "evil.atelierana.ro", "artfest.ro"]) {
    assert.deepEqual(await S.resolveStoreByHost({ db, host, ...op }), { state: "unknown" }, host);
  }
  // expirat: unknown, fără date
  await S.approvePublication({ db, id: db2.id, adminUserId: admin.id, ...op });
  await db.vendorDomain.update({ where: { id: db2.id }, data: { expiresAt: new Date(NOW.getTime() - 1000) } });
  assert.deepEqual(await S.resolveStoreByHost({ db, host: "bianca.ro", ...op }), { state: "unknown" });

  const { storefrontRobots } = await import("../storefront/storefrontSeo.js");
  const resolve = (args) => S.resolveStoreByHost({ ...args, ...op });
  const pub = async (args) => {
    const r = await resolve(args);
    return r.state === "live" ? { ...r, service: { id: r.store.serviceId }, categories: [] } : r;
  };
  const robotsA = await storefrontRobots({ host: "atelierana.ro", db, deps: { publicStorefront: pub } });
  assert.match(robotsA.body, /Sitemap: https:\/\/atelierana\.ro\/sitemap\.xml/);
  const robotsB = await storefrontRobots({ host: "bianca.ro", db, deps: { publicStorefront: pub } });
  assert.equal(robotsB.body, "User-agent: *\nDisallow: /\n");
  assert.doesNotMatch(robotsB.body, /atelierana/);
});

test("suspendat (abonament expirat) => suspended, nimic șters; reactivare => live; marketplaceStatus neatins", { skip }, async () => {
  const a = await vendorWithRequest("ana");
  await liveDomain(a, "atelierana.ro", "Ana");
  const before = await db.vendorService.findUnique({ where: { id: a.service.id } });
  await db.vendorSubscription.update({ where: { id: a.row.id }, data: { status: "canceled", endAt: new Date(NOW.getTime() - 10 * DAY) } });
  assert.equal((await S.resolveStoreByHost({ db, host: "atelierana.ro", ...op })).state, "suspended");
  const views = await S.vendorDomainsView({ db, vendorId: a.vendor.id, ...op });
  assert.deepEqual([views[0].state, views[0].suspendedReason], ["suspended", "plan"]);
  assert.ok(await db.independentStoreVersion.count({ where: { store: { serviceId: a.service.id } } }));
  await db.vendorSubscription.create({
    data: { vendorId: a.vendor.id, planId: plans.pro.id, status: "active", startAt: NOW, endAt: new Date(NOW.getTime() + 30 * DAY), stripeSubscriptionId: "sub_re", meta: { planCode: "pro", period: "month", lastPaidInvoiceId: "in_re" } },
  });
  assert.equal((await S.resolveStoreByHost({ db, host: "atelierana.ro", ...op })).state, "live");
  const after = await db.vendorService.findUnique({ where: { id: a.service.id } });
  assert.equal(after.marketplaceStatus, before.marketplaceStatus);
});

test("downgrade Business -> Pro: implicit primul aprobat; furnizorul alege alt magazin; înapoi pe Business toate revin", { skip }, async () => {
  const biz = await vendorWithRequest("dana", { plan: "business" });
  const s2 = await addStore(biz.vendor.id, "dana2");
  const s3 = await addStore(biz.vendor.id, "dana3");
  const d1 = await liveDomain(biz, "dana1.ro", "D1");
  const d2 = await liveDomain({ ...biz, service: s2 }, "dana2.ro", "D2", { request: false });
  const d3 = await liveDomain({ ...biz, service: s3 }, "dana3.ro", "D3", { request: false });
  const states = async () => Promise.all(["dana1.ro", "dana2.ro", "dana3.ro"].map(async (h) => (await S.resolveStoreByHost({ db, host: h, ...op })).state));
  assert.deepEqual(await states(), ["live", "live", "live"]);

  // downgrade: același abonament, plan Pro
  await db.vendorSubscription.update({ where: { id: biz.row.id }, data: { planId: plans.pro.id, meta: { planCode: "pro", period: "month", lastPaidInvoiceId: "in_x" } } });
  assert.deepEqual(await states(), ["live", "suspended", "suspended"]);
  const view = await S.vendorDomainsView({ db, vendorId: biz.vendor.id, ...op });
  assert.deepEqual(view.map((v) => v.suspendedReason), [null, "plan_store_limit", "plan_store_limit"]);

  // furnizorul alege dana3; un alt furnizor nu poate alege domeniul lui
  const other = await vendorWithRequest("eva");
  await assert.rejects(S.chooseKeptStore({ db, vendorId: other.vendor.id, domainId: d3.id }), (e) => e.code === "domain_not_found");
  await S.chooseKeptStore({ db, vendorId: biz.vendor.id, domainId: d3.id, userId: biz.user.id });
  assert.deepEqual(await states(), ["suspended", "suspended", "live"]);
  assert.equal(await db.vendorDomainEvent.count({ where: { domainId: d3.id, action: "vendor_keep_active" } }), 1);

  // înapoi pe Business: toate trei, fără nicio altă acțiune
  await db.vendorSubscription.update({ where: { id: biz.row.id }, data: { planId: plans.business.id, meta: { planCode: "business", period: "month", lastPaidInvoiceId: "in_y" } } });
  assert.deepEqual(await states(), ["live", "live", "live"]);
  assert.ok([d1, d2].every(Boolean));
});

test("„Am deja un domeniu”: solicitare fără achiziție, orice extensie; Adminul confirmă fără cost, reînnoirea nu e inclusă", { skip }, async () => {
  const a = await vendorWithRequest("ana");
  const basic = await makeVendor("bob", { plan: null });
  await assert.rejects(R.submitExistingDomain({ db, vendorId: basic.vendor.id, serviceId: basic.service.id, hostname: "bob.com", now: NOW }), (e) => e.code === "plan_required");
  await assert.rejects(R.submitExistingDomain({ db, vendorId: a.vendor.id, serviceId: a.service.id, hostname: "shop.ana.com", now: NOW }), (e) => e.code === "subdomain_not_allowed");

  const req = await R.submitExistingDomain({ db, vendorId: a.vendor.id, serviceId: a.service.id, hostname: "https://www.Atelier-Ana.com/", now: NOW });
  assert.deepEqual([req.id, req.source, req.preferredDomain], [a.requestId, "vendor_existing", "atelier-ana.com"], "solicitarea inclusă, neconfigurată, devine cea pentru domeniul existent");
  await assert.rejects(R.submitExistingDomain({ db, vendorId: a.vendor.id, serviceId: a.service.id, hostname: "atelier-ana.com", now: NOW }), (e) => e.code === "domain_already_requested");
  // Pro: un singur loc
  const s2 = await addStore(a.vendor.id, "ana2");
  await assert.rejects(R.submitExistingDomain({ db, vendorId: a.vendor.id, serviceId: s2.id, hostname: "alt.ro", now: NOW }), (e) => e.code === "domain_limit_reached");

  const { domain } = await S.confirmPurchase({
    db,
    input: { ...purchaseInput(a, "atelier-ana.com"), cost: { amount: "999" }, dnsMode: undefined },
    adminUserId: admin.id,
    ...op,
  });
  assert.deepEqual([domain.registrar, domain.dnsMode], ["Deținut de furnizor", "external_records"]);
  const cost = await db.vendorDomainCost.findFirst({ where: { domainId: domain.id } });
  assert.deepEqual([cost.amountCents, cost.artfestCostCents], [0, 0], "Artfest nu plătește nimic");
  const detail = await S.getDomainDetail({ db, id: domain.id, ...op });
  assert.equal(detail.renewal.eligible, false);
  // nimic în DNS: conectarea se face doar la cererea Adminului (aici nu s-a apelat nimic)
  assert.equal((await db.vendorDomain.findUnique({ where: { id: domain.id } })).techStatus, "PURCHASED");
});
