// src/routes/ownAttribution.e2e.test.js
//
// Clienții proprii ai magazinelor (services/ownAttribution.js), end-to-end pe rutele REALE:
// /api/attribution, checkout guest + user, oferte, ledger COD + CARD.
// Harness copiat din orderCommissionSnapshot.e2e.test.js (Prisma in-memory, fără DB, emailuri, Stripe).
//
// Rulare: node --experimental-test-module-mocks --test src/routes/ownAttribution.e2e.test.js

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "sk_test_dummy";

import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";
import { OWN_ATTRIBUTION_RULES_VERSION, ownAttributionConfig } from "../config/ownAttribution.js";
import { COMMISSION_RULES_VERSION, SUBSCRIPTION_PLAN_DEFINITIONS } from "../config/subscriptionPlans.js";

/* =========================================================
   Fake DB generic (in-memory)
========================================================= */

let seq = 0;
const nextId = (p) => `${p}_${++seq}`;

function matchCond(value, cond) {
  if (cond === undefined) return true;
  if (cond === null) return value === null || value === undefined;
  if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime();
  if (typeof cond !== "object" || Array.isArray(cond)) return value === cond;
  if ("some" in cond || "every" in cond || "none" in cond || "is" in cond || "path" in cond) return true;
  for (const [op, v] of Object.entries(cond)) {
    if (op === "in" && !v.includes(value)) return false;
    if (op === "notIn" && v.includes(value)) return false;
    if (op === "not" && (v === null ? value === null || value === undefined : value === v)) return false;
    if (op === "equals" && value !== v) return false;
    if (op === "gte" && !(value >= v)) return false;
    if (op === "gt" && !(value > v)) return false;
    if (op === "lte" && !(value <= v)) return false;
    if (op === "lt" && !(value < v)) return false;
  }
  return true;
}

function matchesWhere(row, where = {}) {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (key.includes("_") && row && !(key in row) && cond && typeof cond === "object" && !Array.isArray(cond)) {
      if (!matchesWhere(row, cond)) return false;
      continue;
    }
    if (key === "AND") {
      if (!(Array.isArray(cond) ? cond : [cond]).every((w) => matchesWhere(row, w))) return false;
      continue;
    }
    if (key === "OR") {
      if (!cond.some((w) => matchesWhere(row, w))) return false;
      continue;
    }
    if (key === "NOT") {
      if ((Array.isArray(cond) ? cond : [cond]).some((w) => matchesWhere(row, w))) return false;
      continue;
    }
    const value = row?.[key];
    // filtru JSON Prisma: { path: [...], equals } (ex. idempotența REFUND pe meta.refShipmentId)
    if (cond && typeof cond === "object" && Array.isArray(cond.path) && "equals" in cond) {
      if (cond.path.reduce((o, k) => o?.[k], value) !== cond.equals) return false;
      continue;
    }
    if (value && typeof value === "object" && !(value instanceof Date) && cond && typeof cond === "object" && !Array.isArray(cond)) {
      if (!matchesWhere(value, cond)) return false;
      continue;
    }
    if (!matchCond(value, cond)) return false;
  }
  return true;
}

const RELATIONS = {
  quoteRequest: {
    product: (row, t) => (t.product || []).find((p) => p.id === row.productId) || null,
    vendor: (row, t) => (t.vendor || []).find((v) => v.id === row.vendorId) || null,
    offers: (row, t) => (t.quoteOffer || []).filter((o) => o.quoteRequestId === row.id),
    user: (row, t) => (t.user || []).find((u) => u.id === row.userId) || null,
  },
  quoteOffer: {
    quoteRequest: (row, t) => (t.quoteRequest || []).find((q) => q.id === row.quoteRequestId) || null,
  },
  cartItem: {
    product: (row, t) => (t.product || []).find((p) => p.id === row.productId) || null,
  },
  shipment: {
    items: (row, t) => (t.shipmentItem || []).filter((i) => i.shipmentId === row.id),
    order: (row, t) => (t.order || []).find((o) => o.id === row.orderId) || null,
    vendor: (row, t) => (t.vendor || []).find((v) => v.id === row.vendorId) || null,
    vendorEarningEntry: (row, t) => (t.vendorEarningEntry || []).find((e) => e.shipmentId === row.id) || null,
    vendorReferralEarningEntry: (row, t) => (t.vendorReferralEarningEntry || []).find((e) => e.shipmentId === row.id) || null,
  },
  vendorCollectionItem: {
    product: (row, t) => (t.product || []).find((p) => p.id === row.productId) || null,
  },
  shipmentItem: {
    shipment: (row, t) => (t.shipment || []).find((s) => s.id === row.shipmentId) || null,
  },
  order: {
    // computeOrderSplits: include { shipments: { include: { items: true } } }
    shipments: (row, t) =>
      (t.shipment || [])
        .filter((s) => s.orderId === row.id)
        .map((s) => ({ ...s, items: (t.shipmentItem || []).filter((i) => i.shipmentId === s.id) })),
  },
};
let currentTables = null;

function withIncludes(name, row, include) {
  if (!row || !include || !RELATIONS[name]) return row;
  const out = { ...row };
  for (const [k, on] of Object.entries(include)) if (on && RELATIONS[name][k]) out[k] = RELATIONS[name][k](row, currentTables);
  return out;
}

function stripRelations(data) {
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) && ("create" in v || "connect" in v || "createMany" in v)) continue;
    out[k] = v;
  }
  return out;
}

function applyData(row, data) {
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === "object" && "increment" in v) row[k] = Number(row[k] || 0) + v.increment;
    else if (v && typeof v === "object" && "decrement" in v) row[k] = Number(row[k] || 0) - v.decrement;
    else row[k] = v;
  }
}

function makeModel(name, rows) {
  // filtre pe relații (ex. { vendorEarningEntry: null }, { shipment: { referrerVendorId } }) - ca Prisma
  const withRelationsForWhere = (r, where) => {
    if (!where || !RELATIONS[name]) return r;
    const o = { ...r };
    for (const k of Object.keys(where)) if (RELATIONS[name][k]) o[k] = RELATIONS[name][k](r, currentTables);
    return o;
  };
  const matches = (r, where) => matchesWhere(withRelationsForWhere(r, where), where);
  const find = (where) => rows.find((r) => matches(r, where));
  return {
    findMany: async ({ where, take, skip, orderBy, include, select } = {}) => {
      let out = rows.filter((r) => matches(r, where));
      if (orderBy && !Array.isArray(orderBy)) {
        const [[k, dir]] = Object.entries(orderBy);
        if (typeof dir === "string") out = [...out].sort((a, b) => (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * (dir === "desc" ? -1 : 1));
      }
      if (skip) out = out.slice(skip);
      if (take) out = out.slice(0, take);
      return out.map((r) => withIncludes(name, { ...r }, include || select));
    },
    findFirst: async ({ where, include, select } = {}) => {
      const r = find(where);
      return r ? withIncludes(name, { ...r }, include || select) : null;
    },
    findUnique: async ({ where, include, select } = {}) => {
      const r = find(where);
      return r ? withIncludes(name, { ...r }, include || select) : null;
    },
    count: async ({ where } = {}) => rows.filter((r) => matchesWhere(r, where)).length,
    create: async ({ data, include }) => {
      const row = { id: data.id || nextId(name), createdAt: new Date(), updatedAt: new Date(), ...stripRelations(data) };
      if (name === "shipment" && Array.isArray(data.items?.create)) {
        currentTables.shipmentItem = currentTables.shipmentItem || [];
        for (const it of data.items.create) currentTables.shipmentItem.push({ id: nextId("shipmentItem"), createdAt: new Date(), shipmentId: row.id, ...it });
      }
      // default-ul Prisma Shipment.direction = OUTBOUND
      if (name === "shipment" && row.direction === undefined) row.direction = "OUTBOUND";
      rows.push(row);
      return withIncludes(name, { ...row }, include);
    },
    createMany: async ({ data }) => {
      for (const d of data) rows.push({ id: d.id || nextId(name), createdAt: new Date(), ...stripRelations(d) });
      return { count: data.length };
    },
    update: async ({ where, data }) => {
      const r = find(where);
      if (!r) throw new Error(`${name}.update: not found`);
      applyData(r, data);
      return { ...r };
    },
    updateMany: async ({ where, data }) => {
      const hit = rows.filter((r) => matchesWhere(r, where));
      hit.forEach((r) => applyData(r, data));
      return { count: hit.length };
    },
    deleteMany: async ({ where } = {}) => {
      const keep = rows.filter((r) => !matchesWhere(r, where));
      const count = rows.length - keep.length;
      rows.splice(0, rows.length, ...keep);
      return { count };
    },
    upsert: async ({ where, create, update }) => {
      const r = find(where);
      if (r) {
        applyData(r, update || {});
        return { ...r };
      }
      const row = { id: create.id || nextId(name), createdAt: new Date(), ...stripRelations(create) };
      rows.push(row);
      return { ...row };
    },
    aggregate: async ({ where, _sum } = {}) => {
      const hit = rows.filter((r) => matches(r, where));
      const sums = {};
      for (const k of Object.keys(_sum || {})) sums[k] = hit.length ? hit.reduce((t, r) => t + Number(r[k] || 0), 0) : null;
      return { _sum: sums, _count: { _all: hit.length } };
    },
    groupBy: async () => [],
  };
}

let db;

function makeDb() {
  const tables = {};
  const models = {};
  const proxy = new Proxy(
    {},
    {
      get(_t, key) {
        if (key === "$transaction") return async (fn) => (typeof fn === "function" ? fn(proxy) : Promise.all(fn));
        if (key === "$queryRaw" || key === "$executeRaw") return async () => [];
        if (key === "__tables") return tables;
        if (typeof key !== "string" || key.startsWith("$") || key === "then") return undefined;
        if (!models[key]) {
          tables[key] = tables[key] || [];
          models[key] = makeModel(key, tables[key]);
        }
        return models[key];
      },
    }
  );
  currentTables = tables;
  return proxy;
}

const dbProxy = new Proxy({}, { get: (_t, k) => db[k] });

/* =========================================================
   Bootstrap
========================================================= */

let server;
let baseUrl;
let currentUser = null;
let paymentCalls;
const restores = [];

before(async () => {
  const reg = (spec, opts) => restores.push(mock.module(spec, opts));

  reg("../db.js", { namedExports: { prisma: dbProxy } });
  reg("@prisma/client", {
    namedExports: {
      PrismaClient: class {
        constructor() {
          return dbProxy;
        }
      },
      Prisma: {},
    },
  });
  reg("../api/auth.js", {
    namedExports: {
      authRequired: (req, res, next) => {
        if (!currentUser) return res.status(401).json({ error: "unauth" });
        req.user = { sub: currentUser.id, id: currentUser.id, role: currentUser.role || "USER" };
        next();
      },
      optionalAuth: (req, _res, next) => {
        if (currentUser) req.user = { sub: currentUser.id, id: currentUser.id };
        next();
      },
      requireRole: () => (_q, _s, n) => n(),
      enforceTokenVersion: (_q, _s, n) => n(),
    },
  });

  const actualMailer = await import("../lib/mailer.js");
  // mailer simulat complet: toate funcțiile send* sunt no-op, iar makeTransport e blocat -
  // niciun email (Resend / SMTP) nu poate pleca din test, indiferent de .env
  const mailerStub = Object.fromEntries(
    Object.entries(actualMailer).map(([name, value]) => [
      name,
      name === "makeTransport"
        ? () => { throw new Error("mailer transport blocat în test"); }
        : typeof value === "function" && name.startsWith("send")
          ? async () => {}
          : value,
    ])
  );
  reg("../lib/mailer.js", {
    namedExports: { ...mailerStub, sendOrderConfirmationEmail: async () => {}, sendVendorNewOrderEmail: async () => {}, sendVendorNewQuoteRequestEmail: async () => {} },
  });
  const actualNotifications = await import("../services/notifications.js");
  reg("../services/notifications.js", {
    namedExports: {
      ...actualNotifications,
      createVendorNotification: async () => {},
      createUserNotification: async () => {},
      notifyVendorOnProductSoldOut: async () => {},
      notifyInfluencerPayoutProfileIncomplete: async () => {},
    },
  });
  const actualOrchestrator = await import("../payments/orchestrator.js");
  reg("../services/marketplaceMessageModeration.js", {
    namedExports: {
      moderateMarketplaceMessage: async ({ senderType } = {}) => ({ allowed: true, reason: null, detections: [], confidence: null, senderType: senderType || null }),
    },
  });
  reg("../payments/orchestrator.js", {
    namedExports: {
      ...actualOrchestrator,
      createPaymentForOrder: async (order) => {
        paymentCalls.push(order.id);
        return { provider: "stripe", redirectUrl: "https://checkout.stripe.test/x" };
      },
    },
  });

  const checkoutRouter = (await import("./chekoutRoutes.js")).default;

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/attribution", (await import("./ownAttributionRoutes.js")).default);
  app.use("/api", checkoutRouter);
  app.use("/api", (await import("./cartRoutes.js")).default);
  app.use("/api/assistant/quotes", (await import("./assistantRoutes/assistant/assistantQuotesRoutes.js")).default);
  app.use("/api/vendor/quotes", (await import("./assistantRoutes/assistant/vendorQuotesRoutes.js")).default);
  app.use("/api/admin", (await import("./adminOrdersRoutes.js")).default);
  app.use("/api/admin", (await import("./adminInvoicesRoutes.js")).default);

  server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  restores.forEach((r) => r.restore());
});

/* =========================================================
   Seed
   Plan 15% pentru toți vendorii; referral cross-vendor implicit 20%
   (referralCommissionBps 0 -> DEFAULT_VENDOR_PROMOTER_COMMISSION_BPS).
   Colecția lui A (colectia-a) conține: a1 (A), b1 (B), c1 (C).
   Campania lui A (toamna-a) - SELECTED_PRODUCTS: a2.
   Vendor A NU are referralCode - colecția trebuie să funcționeze fără el.
========================================================= */

const REF = "teo-31b637";
const inAYear = () => new Date(Date.now() + 365 * 86400000);

function seed() {
  db = makeDb();
  currentUser = null;
  paymentCalls = [];
  const t = db.__tables;

  t.influencerProfile = [
    { id: "inf-1", referralCode: REF, status: "ACTIVE", commissionBps: 5000, createdAt: new Date(), collaborationEndOverride: inAYear(), displayName: "Teo", userId: "user-inf-1" },
    { id: "inf-2", referralCode: "ana-codul", status: "ACTIVE", commissionBps: 5000, createdAt: new Date(), collaborationEndOverride: inAYear(), displayName: "Ana" },
  ];

  const stripeReady = {
    stripeAccountId: "acct_x",
    stripeChargesEnabled: true,
    stripePayoutsEnabled: true,
    stripeDetailsSubmitted: true,
    stripeConnectStatus: "enabled",
  };

  t.vendor = [
    { id: "vendor-a", userId: "user-vendor-a", referralCode: null, referralCommissionBps: 0, displayName: "Atelier A", isActive: true, email: "a@t.ro", user: { email: "a@t.ro" }, ...stripeReady },
    { id: "vendor-b", userId: "user-vendor-b", referralCode: "atelier-b", referralCommissionBps: 0, displayName: "Atelier B", isActive: true, email: "b@t.ro", user: { email: "b@t.ro" }, ...stripeReady },
    { id: "vendor-c", referralCode: "atelier-c", referralCommissionBps: 0, displayName: "Atelier C", isActive: true, email: "c@t.ro", user: { email: "c@t.ro" }, ...stripeReady },
  ];

  const product = (id, vendorId, priceCents) => ({
    id,
    title: `Produs ${id}`,
    images: [],
    priceCents,
    category: "decor",
    currency: "RON",
    acceptsCustom: false,
    styleTags: [],
    occasionTags: [],
    availability: "READY",
    readyQty: 50,
    isActive: true,
    isHidden: false,
    moderationStatus: "APPROVED",
    serviceId: `svc-${vendorId}`,
    service: {
      id: `svc-${vendorId}`,
      title: `Magazin ${vendorId}`,
      vendorId,
      isActive: true,
      estimatedShippingFeeCents: 1500,
      freeShippingThresholdCents: null,
      shippingNotes: null,
      vendor: { billing: null },
    },
  });

  t.product = [
    product("a1", "vendor-a", 10000),
    product("a2", "vendor-a", 5000),
    product("a3", "vendor-a", 8000),
    product("b1", "vendor-b", 8000),
    product("b2", "vendor-b", 6000),
    product("c1", "vendor-c", 4000),
  ];
  t.user = [
    { id: "user-1", email: "client@t.ro", name: "Client" },
    { id: "user-vendor-a", email: "owner-a@t.ro", name: "Owner A" },
    { id: "user-vendor-b", email: "owner-b@t.ro", name: "Owner B" },
    { id: "user-inf-1", email: "teo@t.ro", name: "Teo" },
  ];

  t.vendorCollection = [{ id: "vcol-a", vendorId: "vendor-a", slug: "colectia-a", title: "Colecția A", isActive: true }];
  t.vendorCollectionItem = ["a1", "b1", "c1"].map((productId, position) => ({ collectionId: "vcol-a", productId, position }));

  t.vendorCampaign = [
    {
      id: "camp-a", vendorId: "vendor-a", slug: "toamna-a", isActive: true, scope: "SELECTED_PRODUCTS",
      discountPercent: 10, platformFundingBps: 0, vendorFundingBps: 10000, fundingSource: "VENDOR",
      startsAt: null, endsAt: null, vendor: { isActive: true }, products: [{ productId: "a2" }],
    },
  ];
  t.vendorSubscription = ["vendor-a", "vendor-b", "vendor-c"].map((vendorId) => ({
    id: `sub-${vendorId}`,
    vendorId,
    status: "active",
    startAt: new Date(),
    endAt: inAYear(),
    trialEndsAt: null,
    plan: { code: "pro", name: "Pro", commissionBps: 1500 },
  }));
}

const ADDRESS = {
  firstName: "Ana",
  lastName: "Pop",
  phone: "0722000000",
  email: "ana@t.ro",
  county: "Cluj",
  city: "Cluj-Napoca",
  postalCode: "400000",
  street: "Str. Test 1",
};

const SELECTIONS = {
  "svc-vendor-a": { method: "COURIER" },
  "svc-vendor-b": { method: "COURIER" },
  "svc-vendor-c": { method: "COURIER" },
};

const vcol = (slug = "colectia-a", at = Date.now()) => [{ slug, at }];
const ref = (code, at = Date.now()) => [{ code, at }];

// fără niciun câmp de consimțământ „Atribuire”, fără token
function body({ email, paymentMethod, vendorCollectionSlugs, referralCodes, campaignSlugs, discountCode, vendorCollectionToken }) {
  return {
    address: email ? { ...ADDRESS, email } : ADDRESS,
    customerType: "PF",
    paymentMethod,
    selections: SELECTIONS,
    consents: { terms: true, returns: true },
    ...(vendorCollectionSlugs !== undefined ? { vendorCollectionSlugs } : {}),
    ...(referralCodes ? { referralCodes } : {}),
    ...(campaignSlugs ? { campaignSlugs } : {}),
    ...(discountCode ? { discountCode } : {}),
    ...(vendorCollectionToken ? { vendorCollectionAttribution: vendorCollectionToken } : {}),
  };
}

async function placeGuest({ items, paymentMethod = "COD", ...rest }) {
  const res = await fetch(`${baseUrl}/api/checkout/guest/place`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items, ...body({ paymentMethod, ...rest }) }),
  });
  return { status: res.status, body: await res.json() };
}

async function placeUser({ items, paymentMethod = "COD", userId = "user-1", ...rest }) {
  currentUser = { id: userId };
  db.__tables.cartItem = items.map((it, i) => ({
    id: `ci-${i}`,
    userId,
    productId: it.productId,
    qty: it.qty || 1,
    selectedOptions: {},
    customAnswers: {},
    configurationKey: "default",
    product: db.__tables.product.find((p) => p.id === it.productId),
  }));
  const res = await fetch(`${baseUrl}/api/checkout/place`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body({ paymentMethod, ...rest })),
  });
  return { status: res.status, body: await res.json() };
}

const items = (...ids) => ids.map((productId) => ({ productId, qty: 1 }));
const shipments = () => (db.__tables.shipment || []).filter((s) => s.direction !== "RETURN");
const byVendor = (vendorId) => shipments().find((s) => s.vendorId === vendorId);
const itemsOf = (s) => (db.__tables.shipmentItem || []).filter((i) => i.shipmentId === s.id);
const snap = (s) => Object.fromEntries(itemsOf(s).map((i) => [i.productId, i.vendorCollectionIdSnapshot ?? null]));
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
const saleOf = (s) => (db.__tables.vendorEarningEntry || []).filter((e) => e.shipmentId === s.id && e.type === "SALE");
const referralOf = (s) => (db.__tables.vendorReferralEarningEntry || []).filter((e) => e.shipmentId === s.id && e.type === "SALE");

/* ---------- COD: ledger la livrare (trigger-ul real) ---------- */

async function deliverAndBook(times = 2) {
  const vendorOrders = await import("./vendorOrdersRoutes.js");
  for (const s of shipments()) {
    s.status = "DELIVERED";
    for (let i = 0; i < times; i++) {
      await vendorOrders.ensureSaleLedgerEntry({ vendorId: s.vendorId, shipmentId: s.id });
      await vendorOrders.ensureInfluencerSaleLedgerEntry({ shipmentId: s.id });
      await vendorOrders.ensureVendorReferralSaleLedgerEntry({ shipmentId: s.id });
    }
  }
}

/* ---------- CARD: aceiași pași ca webhook-ul payment_intent.succeeded ---------- */

async function bookCardPayment(orderId) {
  const { computeOrderSplits, allocateStripeFee, computeVendorPayouts } = await import("../payments/marketplaceCalc.js");
  const card = await import("../services/cardSaleLedger.js");
  const vendorOrders = await import("./vendorOrdersRoutes.js");

  const splits = await computeOrderSplits(orderId);
  const payouts = computeVendorPayouts({ vendors: allocateStripeFee({ vendors: splits.vendors, feeNet: 0 }) });

  for (const payout of payouts) {
    const allocation = await card.planCardSaleEntries({
      db,
      orderId,
      vendorId: payout.vendorId,
      payout,
      computeEarning: vendorOrders.computeVendorEarningForShipment,
    });

    await card.upsertCardSaleEntries({
      db,
      orderId,
      vendorId: payout.vendorId,
      allocation,
      transferId: `tr_${payout.vendorId}`,
      currency: "RON",
      buildMeta: (row) =>
        card.buildCardSaleEntryMeta({ payout, row, orderId, paymentIntentId: "pi_1", chargeId: "ch_1", feeTotal: 0 }),
    });
  }

  return splits;
}

async function cardDeliverAndBook(orderId, times = 2) {
  await bookCardPayment(orderId);
  await deliverAndBook(times); // la livrare: SALE există deja (upsert no-op), referral din meta
}


/* =========================================================
   Planurile REALE; a1 = 100 lei, a2 = 50 (vendor A), b1 = 80 (B), c1 = 40 (C).
   „browser” = un vizitator cu cookie-ul lui; consimțământul e presupus dat (touch) sau nu (fără touch).
========================================================= */

const HOUR = 3600000;
const DAY = 24 * HOUR;
const OWN_A = "atelier-a";
const planRow = (code) => ({ id: `plan-${code}`, ...SUBSCRIPTION_PLAN_DEFINITIONS.find((p) => p.code === code) });

function setPlan(vendorId, code) {
  const sub = db.__tables.vendorSubscription.find((s) => s.vendorId === vendorId);
  Object.assign(sub, { startAt: new Date(Date.now() - DAY), plan: planRow(code) });
}

function prepare({ a = "pro", b = "basic", c = "basic" } = {}) {
  seed();
  db.__tables.subscriptionPlan = ["basic", "pro", "business"].map(planRow);
  db.__tables.vendor.find((v) => v.id === "vendor-a").referralCode = OWN_A;
  setPlan("vendor-a", a);
  setPlan("vendor-b", b);
  setPlan("vendor-c", c);
}

beforeEach(() => {
  process.env.OWN_ATTRIBUTION_ENABLED = "true";
  prepare();
});

const rows = () => db.__tables.customerVendorAttribution || [];
const code = (value, at = Date.now(), extra = {}) => [{ code: value, at, ...extra }];

function browser() {
  let cookie = "";
  const send = async (method, path, data, user) => {
    currentUser = user ? { id: user } : null;
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    for (const line of res.headers.getSetCookie()) if (line.startsWith("af_attr=")) cookie = line.split(";")[0];
    return { status: res.status, body: await res.json(), setCookie: res.headers.getSetCookie() };
  };
  return {
    get cookie() { return cookie; },
    set cookie(value) { cookie = value; },
    touch: (referralCodes, { user, ...extra } = {}) => send("POST", "/api/attribution/touch", { referralCodes, ...extra }, user),
    forget: (user) => send("DELETE", "/api/attribution", null, user),
    // întoarce { vendorId: [sursă, procent, comision] } + comenzile fixate
    async buy(products, { user, paymentMethod = "COD", ...extra } = {}) {
      for (const t of ["shipment", "shipmentItem", "shipmentCommissionSnapshot", "order"]) if (db.__tables[t]) db.__tables[t].length = 0;
      if (user) {
        // în același tablou: modelul in-memory îl ține de la prima folosire
        const cart = (db.cartItem, db.__tables.cartItem);
        cart.splice(0, cart.length, ...products.map((productId, i) => ({
          id: `ci-${i}`, userId: user, productId, qty: 1, selectedOptions: {}, customAnswers: {}, configurationKey: "default",
          product: db.__tables.product.find((p) => p.id === productId),
        })));
      }
      const res = await send(
        "POST", user ? "/api/checkout/place" : "/api/checkout/guest/place",
        { items: items(...products), ...body({ paymentMethod, ...extra }), ...extra }, user
      );
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return Object.fromEntries(
        db.__tables.shipmentCommissionSnapshot.map((s) => [s.vendorId.replace("vendor-", ""), [s.attributionSource, s.commissionBps, s.commissionNet]])
      );
    },
  };
}

/* ---------- persistență ---------- */

test("clientul propriu navighează, vizitează alte magazine și revine direct -> rămâne al lui A (0%), B la standard", async () => {
  const client = browser();
  await client.touch(code(OWN_A));
  // sesiune nouă: nimic în memorie, doar cookie-ul; în coș sunt produse de la doi vânzători
  assert.deepEqual(await client.buy(["a1", "b1"]), { a: ["OWN_LINK", 0, 0], b: ["ARTFEST", 1200, 9.6] });
  // a doua comandă la același vânzător, după 60 de zile
  rows().forEach((r) => ["firstTouchAt", "lastTouchAt", "expiresAt"].forEach((k) => (r[k] = new Date(r[k].getTime() - 60 * DAY))));
  assert.deepEqual(await client.buy(["a1"]), { a: ["OWN_LINK", 0, 0] });
});

test("linkul altui magazin nu o șterge; atribuiri proprii către mai mulți vânzători simultan", async () => {
  const client = browser();
  await client.touch(code(OWN_A));
  await client.touch(code("atelier-b"));
  assert.deepEqual(await client.buy(["a1", "b1", "c1"]), {
    a: ["OWN_LINK", 0, 0], b: ["OWN_LINK", 500, 4], c: ["ARTFEST", 1200, 4.8],
  });
});

for (const [plan, own, artfest] of [["basic", 500, 1200], ["pro", 0, 500], ["business", 0, 300]]) {
  for (const paymentMethod of ["COD", "CARD"]) {
    test(`${plan} / ${paymentMethod}: client propriu ${own / 100}%, client Artfest ${artfest / 100}% - în snapshot și în ledger`, async () => {
      for (const [isOwn, bps] of [[true, own], [false, artfest]]) {
        prepare({ a: plan });
        const client = browser();
        if (isOwn) await client.touch(code(OWN_A));
        const result = await client.buy(["a1", "a2"], { paymentMethod });
        assert.deepEqual(result.a, [isOwn ? "OWN_LINK" : "ARTFEST", bps, (150 * bps) / 10000]);

        const fixed = db.__tables.shipmentCommissionSnapshot[0];
        assert.equal(fixed.rulesVersion, OWN_ATTRIBUTION_RULES_VERSION);
        assert.equal(Boolean(fixed.earning.ownAttribution), isOwn);

        // atribuirea dispare după comandă -> comisionul rămâne
        rows().length = 0;
        if (paymentMethod === "CARD") await cardDeliverAndBook(db.__tables.order[0].id);
        else await deliverAndBook();
        assert.equal(Number(saleOf(byVendor("vendor-a"))[0].commissionNet), (150 * bps) / 10000);
      }
    });
  }
}

test("expirare: 90 de zile de la ultima vizită proprie; revenirea prin link prelungește, iar expirata nu mai contează", async () => {
  const client = browser();
  await client.touch(code(OWN_A));
  const [row] = rows();
  assert.equal(row.expiresAt - row.lastTouchAt, 90 * DAY);

  const first = new Date(Date.now() - 80 * DAY);
  Object.assign(row, { firstTouchAt: first, lastTouchAt: first, expiresAt: new Date(Date.now() + 10 * DAY) });
  await client.touch(code(OWN_A));
  assert.equal(rows()[0].firstTouchAt.getTime(), first.getTime());
  assert.ok(rows()[0].expiresAt > Date.now() + 89 * DAY);

  rows()[0].expiresAt = new Date(Date.now() - 1000);
  assert.deepEqual(await client.buy(["a1"]), { a: ["ARTFEST", 500, 5] });
});

test("durata se configurează central", () => {
  assert.equal(ownAttributionConfig({}).windowMs, 90 * DAY);
  assert.equal(ownAttributionConfig({ OWN_ATTRIBUTION_DAYS: "30" }).windowMs, 30 * DAY);
  assert.equal(ownAttributionConfig({ OWN_ATTRIBUTION_DAYS: "-1" }).windowMs, 90 * DAY);
  assert.equal(ownAttributionConfig({}).enabled, false);
});

test("autentificare după atribuirea ca vizitator -> trece pe cont și funcționează de pe alt dispozitiv", async () => {
  const phone = browser();
  await phone.touch(code(OWN_A));
  const since = rows()[0].firstTouchAt.getTime();

  // și fără sincronizare, comanda logată pe același dispozitiv o vede
  assert.deepEqual((await phone.buy(["a1"], { user: "user-1" })).a, ["OWN_LINK", 0, 0]);

  await phone.touch([], { user: "user-1" });
  assert.deepEqual(rows().map((r) => [r.ownerKey.slice(0, 2), r.userId, r.firstTouchAt.getTime()]), [["v:", null, since], ["u:", "user-1", since]]);

  const laptop = browser();
  assert.deepEqual((await laptop.buy(["a1"], { user: "user-1" })).a, ["OWN_LINK", 0, 0]);
  // alt cont, alt dispozitiv: nimic
  assert.deepEqual((await browser().buy(["a1"], { user: "user-inf-1" })).a, ["ARTFEST", 500, 5]);
});

test("fără consimțământ: nimic pe server, linkul contează doar în navigarea curentă", async () => {
  const client = browser();
  assert.deepEqual((await client.buy(["a1", "b1"], { referralCodes: code(OWN_A) })).a, ["OWN_LINK", 0, 0]);
  assert.equal(rows().length, 0);
  assert.equal(client.cookie, "");
  assert.deepEqual((await client.buy(["a1"])).a, ["ARTFEST", 500, 5]);
});

test("mai multe linkuri în aceeași navigare, fără consimțământ: fiecare vânzător își păstrează clientul", async () => {
  const now = Date.now();
  const result = await browser().buy(["a1", "b1"], { referralCodes: [...code("atelier-b", now), ...code(OWN_A, now - 1000)] });
  assert.deepEqual(result, { a: ["OWN_LINK", 0, 0], b: ["OWN_LINK", 500, 4] });
});

test("retragerea consimțământului șterge tot: vizitator, cont, cookie", async () => {
  const client = browser();
  await client.touch(code(OWN_A), { user: "user-1" });
  assert.equal(rows().length, 2);
  const res = await client.forget("user-1");
  assert.equal(rows().length, 0);
  assert.match(res.setCookie.join(), /af_attr=;/);
});

/* ---------- ce NU creează și NU suprascrie atribuirea ---------- */

function seedCode(extra = {}) {
  db.__tables.discountCode = [{
    id: "dc", code: "PUBLIC20", ownerType: "VENDOR", vendorId: "vendor-a", influencerId: null, scope: "SELECTED_PRODUCTS", vendorCollectionId: null,
    discountType: "PERCENT", discountPercent: 20, discountAmountCents: null, currency: "RON", minimumOrderCents: null, maxDiscountCents: null,
    fundingSource: "VENDOR", platformFundingBps: 0, vendorFundingBps: 10000, status: "ACTIVE", isActive: true, startsAt: null, endsAt: null,
    usageLimit: null, usageLimitPerUser: null, usedCount: 0, ...extra,
  }];
  db.__tables.discountCodeProduct = [{ discountCodeId: "dc", productId: "a1", createdAt: new Date() }];
}

test("codul public dă reducerea, dar nu creează și nu suprascrie atribuirea", async () => {
  seedCode();
  // client Artfest + codul lui A: 5% din prețul redus (80 lei)
  assert.deepEqual((await browser().buy(["a1"], { discountCode: "PUBLIC20" })).a, ["ARTFEST", 500, 4]);
  assert.equal(Number(db.__tables.shipmentItem[0].price), 80);
  assert.equal(byVendor("vendor-a").vendorReferralCommissionOverrideBps, null);

  const client = browser();
  await client.touch(code(OWN_A));
  assert.deepEqual((await client.buy(["a1"], { discountCode: "PUBLIC20" })).a, ["OWN_LINK", 0, 0]);
});

test("colecția sau campania descoperită în marketplace dă reducerea, nu și comisionul propriu", async () => {
  const result = await browser().buy(["a1", "a2"], { vendorCollectionSlugs: vcol(), campaignSlugs: ["toamna-a"] });
  // a1 100 + a2 45 (-10% din campanie) = 145 × 5%
  assert.deepEqual(result.a, ["ARTFEST", 500, 7.25]);
  assert.equal(byVendor("vendor-a").campaignId, "camp-a");
  assert.equal(byVendor("vendor-a").campaignCommissionBps, null);

  const client = browser();
  await client.touch(code(OWN_A));
  assert.deepEqual((await client.buy(["a1", "a2"], { vendorCollectionSlugs: vcol(), campaignSlugs: ["toamna-a"] })).a, ["OWN_LINK", 0, 0]);
});

test("publicitatea Artfest: același parcurs -> client Artfest; după 24h sau dacă era deja client propriu -> al magazinului", async () => {
  const now = Date.now();

  // cu consimțământ: reclamă, apoi linkul lui A peste o oră
  const fromAd = browser();
  await fromAd.touch([], { artfestAdAt: now - HOUR });
  await fromAd.touch(code(OWN_A));
  assert.equal(rows().length, 0);
  assert.deepEqual((await fromAd.buy(["a1"])).a, ["ARTFEST", 500, 5]);
  // linkul din memorie nu ocolește regula
  assert.deepEqual((await fromAd.buy(["a1"], { referralCodes: code(OWN_A) })).a, ["ARTFEST", 500, 5]);

  // fără consimțământ: aceeași regulă, din navigarea curentă
  assert.deepEqual((await browser().buy(["a1"], { referralCodes: code(OWN_A), artfestAdAt: now - HOUR })).a, ["ARTFEST", 500, 5]);

  // parcurs nou, după 25h
  const later = browser();
  await later.touch([], { artfestAdAt: now - 25 * HOUR });
  await later.touch(code(OWN_A));
  assert.deepEqual((await later.buy(["a1"])).a, ["OWN_LINK", 0, 0]);

  // era client propriu înainte de reclamă
  const loyal = browser();
  await loyal.touch(code(OWN_A, now - 2 * HOUR));
  await loyal.touch([], { artfestAdAt: now - HOUR });
  assert.deepEqual((await loyal.buy(["a1"])).a, ["OWN_LINK", 0, 0]);
});

/* ---------- mai multe surse pentru același magazin ---------- */

test("influencer: primul care aduce clientul decide procentul; venit după, rămâne plătit din comisionul rămas", async () => {
  const now = Date.now();
  prepare({ a: "basic" });

  const influencerFirst = [...code(OWN_A, now), ...code(REF, now - 1000)];
  assert.deepEqual((await browser().buy(["a1"], { referralCodes: influencerFirst })).a, ["INFLUENCER", 1200, 12]);

  const ownFirst = [...code(REF, now), ...code(OWN_A, now - 1000)];
  assert.deepEqual((await browser().buy(["a1"], { referralCodes: ownFirst })).a, ["OWN_LINK", 500, 5]);
  assert.equal(byVendor("vendor-a").influencerId, "inf-1");
  await deliverAndBook();
  const [earning] = db.__tables.influencerEarningEntry;
  assert.equal(Number(earning.earningNet), 2.5); // 50% din cei 5 lei

  // re-vizitarea linkului propriu nu schimbă ordinea (firstAt)
  const revisited = [...code(OWN_A, now, { firstAt: now - 2000 }), ...code(REF, now - 1000)];
  assert.deepEqual((await browser().buy(["a1"], { referralCodes: revisited })).a, ["OWN_LINK", 500, 5]);
});

test("influencer pe comandă proprie la 0%: fără câștig negativ sau eroare", async () => {
  const client = browser();
  await client.touch(code(OWN_A, Date.now() - 1000));
  await client.buy(["a1"], { referralCodes: code(REF) });
  await deliverAndBook();
  assert.equal((db.__tables.influencerEarningEntry || []).reduce((t, e) => t + Number(e.earningNet), 0), 0);
  assert.equal(Number(saleOf(byVendor("vendor-a"))[0].vendorNet), 100);
});

test("recomandarea altui vânzător nu ia clientul propriu; fără atribuire proprie funcționează ca înainte", async () => {
  const client = browser();
  await client.touch(code(OWN_A));
  await client.buy(["a1", "c1"], { referralCodes: code("atelier-b") });
  assert.equal(byVendor("vendor-a").referrerVendorId, null);
  assert.equal(byVendor("vendor-a").vendorReferralCommissionOverrideBps, 0);
  assert.equal(byVendor("vendor-c").referrerVendorId, "vendor-b");
  // atribuirea reținută a lui A nu îi aduce câștig din comenzile altora
  await client.buy(["c1"]);
  assert.equal(byVendor("vendor-c").referrerVendorId, null);
});

/* ---------- manipulare ---------- */

test("manipulare din frontend: cookie fals, sursă, vânzător, durată sau procent trimise de client nu au efect", async () => {
  const forged = {
    source: "OWN_DOMAIN", vendorId: "vendor-a", serviceId: "svc-vendor-a", ownOrder: { source: "OWN_LINK" }, ownOrdersBps: 0,
    expiresAt: Date.now() + 9999 * DAY, attributionSource: "OWN_LINK", commissionBps: 0,
  };
  const client = browser();
  await client.touch([], forged);
  await client.touch([{ code: "nu-exista", at: Date.now(), vendorId: "vendor-a" }], forged);
  await client.touch(code(REF), forged); // cod de influencer
  await client.touch("atelier-a", forged);
  assert.equal(rows().length, 0);

  for (const cookie of ["af_attr=abc", `af_attr=${jwt.sign({ v: "x" }, "alt-secret", { audience: "own-attribution" })}`, `af_attr=${jwt.sign({ v: "x", sub: "user-1" }, process.env.JWT_SECRET)}`]) {
    client.cookie = cookie;
    assert.deepEqual((await client.buy(["a1"], forged)).a, ["ARTFEST", 500, 5]);
  }

  // moment din viitor -> limitat la acum, deci durata nu se poate umfla
  const future = browser();
  await future.touch(code(OWN_A, Date.now() + 500 * DAY));
  assert.ok(rows()[0].expiresAt <= Date.now() + 90 * DAY);

  // vânzător inactiv
  prepare();
  db.__tables.vendor.find((v) => v.id === "vendor-a").isActive = false;
  await browser().touch(code(OWN_A));
  assert.equal(rows().length, 0);
});

test("identificatorul vizitatorului nu ajunge în baza de date în clar, iar cookie-ul e httpOnly", async () => {
  const client = browser();
  const res = await client.touch(code(OWN_A));
  assert.match(res.setCookie.join(), /HttpOnly/);
  const { v } = jwt.decode(client.cookie.slice("af_attr=".length));
  assert.ok(v && !JSON.stringify(rows()).includes(v));
  assert.deepEqual(res.body, { ok: true, enabled: true });
});

/* ---------- oferte ---------- */

test("cerere de ofertă: clientul propriu se fixează la cerere și rămâne la acceptare, și dacă atribuirea expiră între timp", async () => {
  const send = async (method, path, data, user, cookie) => {
    currentUser = user;
    const res = await fetch(`${baseUrl}${path}`, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(data) });
    const json = await res.json();
    assert.ok(res.status < 300, `${path}: ${res.status} ${JSON.stringify(json)}`);
    return json;
  };
  for (const [isOwn, expected] of [[true, ["OWN_LINK", 0]], [false, ["ARTFEST", 500]]]) {
    prepare();
    const client = browser();
    if (isOwn) await client.touch(code(OWN_A));
    const buyer = { id: "user-1", sub: "user-1", role: "USER" };
    await send("POST", "/api/assistant/quotes", { productId: "a1", quantity: 1, requestData: {}, quoteSchemaAnswers: {} }, buyer, client.cookie);
    const quote = db.__tables.quoteRequest.at(-1);
    rows().length = 0;
    await send("POST", `/api/vendor/quotes/${quote.id}/offers`, { shippingTotal: 0, items: [{ productId: "a1", title: "Produs a1", quantity: 1, unitPrice: 200 }] }, { id: "user-vendor-a", sub: "user-vendor-a", role: "VENDOR", vendorId: "vendor-a" });
    await send("POST", `/api/assistant/quotes/${quote.id}/offers/${db.__tables.quoteOffer.at(-1).id}/accept`, { shippingAddress: { ...ADDRESS, name: "Ana Pop", recipientName: "Ana Pop" }, customerType: "PF", paymentMethod: "COD" }, buyer);
    const [fixed] = db.__tables.shipmentCommissionSnapshot;
    assert.deepEqual([fixed.attributionSource, fixed.commissionBps], expected);
  }
});

/* ---------- domeniul propriu (pregătire) ---------- */

test("domeniul propriu: magazinul e stabilit de server, iar atribuirea e doar pentru magazinul lui", async () => {
  const { ownDomainTouch, recordOwnTouches, loadOwnAttributions } = await import("../services/ownAttribution.js");
  db.__tables.vendorService = [{ id: "svc-vendor-a", vendorId: "vendor-a", isActive: true }];
  assert.equal(await ownDomainTouch("svc-inexistent", { db }), null);

  const touch = await ownDomainTouch("svc-vendor-a", { db });
  await recordOwnTouches({ userId: "user-1", touches: [touch], db });
  const own = await loadOwnAttributions({ req: {}, userId: "user-1", vendorIds: ["vendor-a"], db });
  assert.equal(own({ vendorId: "vendor-a", serviceId: "svc-vendor-a" }).source, "OWN_DOMAIN");
  assert.equal(own({ vendorId: "vendor-a", serviceId: "alt-magazin" }), null);
  assert.deepEqual((await browser().buy(["a1"], { user: "user-1" })).a, ["OWN_DOMAIN", 0, 0]);
});

/* ---------- pornire / lipsa tabelului ---------- */

test("oprit (implicit): regulile existente rămân, iar endpointul nu reține nimic", async () => {
  delete process.env.OWN_ATTRIBUTION_ENABLED;
  const client = browser();
  assert.deepEqual((await client.touch(code(OWN_A))).body, { ok: true, enabled: false });
  assert.deepEqual([rows().length, client.cookie], [0, ""]);
  seedCode();
  assert.deepEqual((await client.buy(["a1"], { discountCode: "PUBLIC20" })).a, ["OWN_DISCOUNT_CODE", 0, 0]);
  assert.equal(db.__tables.shipmentCommissionSnapshot[0].rulesVersion, COMMISSION_RULES_VERSION);
});

test("tabelul lipsește (migrație neaplicată): comanda merge, cu linkul din navigarea curentă", async () => {
  const { loadOwnAttributions, recordOwnTouches } = await import("../services/ownAttribution.js");
  const missing = async () => { throw Object.assign(new Error("no table"), { code: "P2021" }); };
  const noTable = { vendor: db.vendor, customerVendorAttribution: { findMany: missing, findUnique: missing, deleteMany: missing } };
  for (const fake of [noTable, { vendor: db.vendor }]) {
    const own = await loadOwnAttributions({ req: {}, userId: "user-1", vendorIds: ["vendor-a"], referralCodes: code(OWN_A), db: fake });
    assert.equal(own({ vendorId: "vendor-a" }).source, "OWN_LINK");
    assert.equal(await recordOwnTouches({ userId: "user-1", touches: [], db: fake }), false);
  }
});
