// Județul și localitatea în „Setări -> Date facturare” (VendorBilling = sursa unică), pe PostgreSQL REAL,
// prin ruta HTTP reală PUT/GET /api/vendors/me/billing. Zero rețea externă (fetch blocat), fără ANAF
// (furnizori „independent_creator”), fără Stripe / SmartBill / emailuri.
//
// Acoperă: furnizor existent cu valorile copiate de migrația 20261217120000, salvarea cu o versiune veche a
// formularului (fără câmpurile noi) care nu le șterge, completarea / modificarea / ștergerea lor (opționale),
// București = sector, valori invalide refuzate fără efect, tabela veche VendorBillingLocality ignorată.
//
// OPT-IN: rulează doar cu BILLING_PG_URL spre o bază LOCALĂ de test (127.0.0.1 / localhost, numele conține
// „test”) cu toate migrațiile aplicate (inclusiv 20261217120000_vendor_billing_county_city):
//
//   BILLING_PG_URL=postgresql://postgres@127.0.0.1:55443/billingmig_test \
//   BILLING_PRISMA_CLIENT=<director client Prisma generat din schema curentă> \
//   npm run test:backend:file -- src/routes/vendorBillingLocality.pg.test.js

import { test, mock, before, after } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import crypto from "node:crypto";

const URL_ = process.env.BILLING_PG_URL || "";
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
  JWT_SECRET: "billing-locality-pg-test-secret",
});

const skip = safe ? false : "BILLING_PG_URL lipsește sau nu e o bază locală de test";
const RUN = crypto.randomBytes(4).toString("hex");

let db;
let server;
let baseUrl;
let fetchReal;
let jwt;
let details; // getBillingDetails
const F = {};

const sign = (sub) => jwt.sign({ sub, role: "VENDOR", tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });

async function http(method, path, { token, body } = {}) {
  const res = await fetchReal(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

// formularul din Setări, așa cum îl trimite frontendul (versiunea veche nu avea county / city)
const form = (tag, extra = {}) => ({
  sellerType: "independent_creator",
  traderStatus: "NON_PROFESSIONAL",
  vendorName: `Atelier ${tag}`,
  address: `Str. ${tag} 10`,
  email: `${tag}-${RUN}@billing-test.invalid`,
  contactPerson: "Ana Pop",
  phone: "+40722000000",
  taxResponsibilityConfirmed: true,
  independentTermsConfirmed: true,
  ...extra,
});

before(async () => {
  if (skip) return;
  fetchReal = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(baseUrl || "\0")) return fetchReal(url, init);
    throw new Error(`rețea blocată în test: ${url}`);
  };

  const clientPath = process.env.BILLING_PRISMA_CLIENT;
  const { PrismaClient } = clientPath ? await import(pathToFileURL(`${clientPath}/index.js`).href) : await import("@prisma/client");
  db = new PrismaClient({ datasources: { db: { url: URL_ } } });
  mock.module(new URL("../db.js", import.meta.url).href, { namedExports: { prisma: db } });
  jwt = (await import("jsonwebtoken")).default;
  ({ getBillingDetails: details } = await import("../services/subscriptionBillingDetails.js"));

  const mkVendor = async (tag) => {
    const user = await db.user.create({ data: { email: `${tag}-${RUN}@billing-test.invalid`, role: "VENDOR", status: "ACTIVE" } });
    const vendor = await db.vendor.create({ data: { userId: user.id, displayName: `Atelier ${tag} ${RUN}`, isActive: true } });
    return { user, vendor, token: sign(user.id) };
  };
  // A: existent, cu valorile copiate de migrație; B: existent, fără județ/localitate, dar cu formularul vechi
  F.A = await mkVendor("a");
  F.B = await mkVendor("b");
  const { taxResponsibilityConfirmed, independentTermsConfirmed, ...base } = form("a");
  await db.vendorBilling.create({ data: { ...base, vendorId: F.A.vendor.id, county: "Cluj", city: "Cluj-Napoca" } });
  const { taxResponsibilityConfirmed: t2, independentTermsConfirmed: i2, ...baseB } = form("b");
  await db.vendorBilling.create({ data: { ...baseB, vendorId: F.B.vendor.id } });
  await db.vendorBillingLocality.create({ data: { vendorId: F.B.vendor.id, county: "Iași", city: "Iași" } });

  const express = (await import("express")).default;
  const app = express();
  app.use(express.json());
  app.use("/api/vendors", (await import("./billingRoutes.js")).default);
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  const vendorIds = [F.A?.vendor.id, F.B?.vendor.id].filter(Boolean);
  await db.vendorBillingLocality.deleteMany({ where: { vendorId: { in: vendorIds } } }).catch(() => {});
  await db.vendorBilling.deleteMany({ where: { vendorId: { in: vendorIds } } }).catch(() => {});
  await db.vendor.deleteMany({ where: { id: { in: vendorIds } } }).catch(() => {});
  await db.user.deleteMany({ where: { email: { endsWith: `-${RUN}@billing-test.invalid` } } }).catch(() => {});
  server?.close();
  await db?.$disconnect();
});

const stored = (who) => db.vendorBilling.findUnique({ where: { vendorId: F[who].vendor.id } });

test("furnizor existent: valorile copiate apar în Setări și sunt complete pentru abonament", { skip }, async () => {
  const res = await http("GET", "/api/vendors/me/billing", { token: F.A.token });
  assert.equal(res.status, 200);
  assert.deepEqual([res.json.billing.county, res.json.billing.city], ["Cluj", "Cluj-Napoca"]);
  assert.deepEqual((await details({ db, vendorId: F.A.vendor.id })).missing, []);
});

test("salvarea cu o versiune veche a formularului (fără county/city) nu le șterge", { skip }, async () => {
  const res = await http("PUT", "/api/vendors/me/billing", { token: F.A.token, body: form("a", { address: "Str. Nouă 5" }) });
  assert.equal(res.status, 200);
  const row = await stored("A");
  assert.deepEqual([row.address, row.county, row.city], ["Str. Nouă 5", "Cluj", "Cluj-Napoca"]);
});

test("fără județ/localitate: salvarea merge (opționale); abonamentul le cere; tabela veche e ignorată", { skip }, async () => {
  const res = await http("PUT", "/api/vendors/me/billing", { token: F.B.token, body: form("b", { county: "", city: "" }) });
  assert.equal(res.status, 200);
  const row = await stored("B");
  assert.deepEqual([row.county, row.city], [null, null]);
  assert.deepEqual((await details({ db, vendorId: F.B.vendor.id })).missing, ["county", "city"]);
});

test("completare, modificare și București = sector; valorile invalide sunt refuzate fără efect", { skip }, async () => {
  const put = (extra) => http("PUT", "/api/vendors/me/billing", { token: F.B.token, body: form("b", extra) });

  assert.equal((await put({ county: "Iași", city: "Pașcani" })).status, 200);
  assert.deepEqual((await details({ db, vendorId: F.B.vendor.id })).details.city, "Pașcani");

  // modificarea ulterioară se salvează doar în VendorBilling; tabela veche rămâne cum era
  assert.equal((await put({ county: "București", city: "Sector 4" })).status, 200);
  const d = (await details({ db, vendorId: F.B.vendor.id })).details;
  assert.deepEqual([d.county, d.city], ["București", "Sector 4"]);
  const old = await db.vendorBillingLocality.findUnique({ where: { vendorId: F.B.vendor.id } });
  assert.deepEqual([old.county, old.city], ["Iași", "Iași"]);

  for (const bad of [{ county: "București", city: "Ilfov" }, { county: "Narnia", city: "Oraș" }, { county: "Cluj", city: "x" }]) {
    const res = await put(bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  const row = await stored("B");
  assert.deepEqual([row.county, row.city], ["București", "Sector 4"]);
});
