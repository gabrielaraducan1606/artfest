// src/routes/orderCommissionSnapshot.e2e.test.js
//
// Comisionul fixat la plasarea comenzii, end-to-end pe rutele REALE de checkout
// (guest + user, COD + CARD), ledger, retur, abonamente:
//   planul efectiv -> procent Artfest / comenzi proprii -> ShipmentCommissionSnapshot ->
//   ledger COD / CARD, refund, rapoarte.
//
// Harness copiat din vendorDiscountCodeSelectedProducts.e2e.test.js (Prisma in-memory,
// fără conexiune la DB, fără emailuri, fără Stripe).
//
// Rulare: node --experimental-test-module-mocks --test src/routes/orderCommissionSnapshot.e2e.test.js

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "sk_test_dummy";

import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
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
      if (data.id && rows.some((r) => r.id === data.id)) throw Object.assign(new Error("unique"), { code: "P2002" });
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
        tables[key] = tables[key] || [];
        // testele pot înlocui tabelul după prima folosire (ex. setPlan)
        if (models[key]?.rows !== tables[key]) models[key] = { rows: tables[key], model: makeModel(key, tables[key]) };
        return models[key].model;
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

// Stripe simulat: o plată și transferurile ei, cu rambursările făcute
const stripeState = { charge: null, transfers: {} };
const amountOf = (list) => list.reduce((t, r) => t + r.amount, 0);
const stripeFake = {
  charges: { retrieve: async () => ({ id: "ch_1", currency: "ron", created: 1, amount: stripeState.charge.amount, amount_refunded: amountOf(stripeState.charge.refunds) }) },
  refunds: {
    list: async () => ({ data: stripeState.charge.refunds }),
    create: async ({ amount, metadata }) => {
      const refund = { id: `re_${stripeState.charge.refunds.length}`, amount, metadata, status: "succeeded" };
      stripeState.charge.refunds.push(refund);
      return refund;
    },
  },
  balance: { retrieve: async () => ({ available: [{ currency: "ron", amount: 1e9 }], pending: [] }) },
  transfers: {
    retrieve: async (id) => ({
      id, currency: "ron", created: 2, amount: stripeState.transfers[id].amount, amount_reversed: amountOf(stripeState.transfers[id].reversals),
      metadata: { orderId: stripeState.orderId, vendorId: id.slice(3) },
    }),
    list: async () => ({ data: await Promise.all(Object.keys(stripeState.transfers).map(stripeFake.transfers.retrieve)), has_more: false }),
    listReversals: async (id) => ({ data: stripeState.transfers[id].reversals }),
    createReversal: async (id, { amount, metadata }) => {
      const reversal = { id: `trr_${stripeState.transfers[id].reversals.length}`, amount, metadata };
      stripeState.transfers[id].reversals.push(reversal);
      return reversal;
    },
  },
};
const restores = [];

before(async () => {
  const reg = (spec, opts) => restores.push(mock.module(spec, opts));

  reg("../db.js", { namedExports: { prisma: dbProxy } });
  reg("../lib/stripe.js", { namedExports: { stripe: stripeFake } });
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

beforeEach(seed);

// regulile financiare noi (config/financialRules.js): OPRITE implicit în fiecare test; pornite explicit doar
// în testele care le verifică
const RULE_ENV = { DISCOUNT: "ARTFEST_DISCOUNT_FULL_COVERAGE_ENABLED", CARRY: "COMMISSION_CREDIT_CARRY_ENABLED" };
const rulesOn = (...rules) => rules.forEach((r) => (process.env[RULE_ENV[r]] = "true"));
beforeEach(() => {
  for (const key of Object.values(RULE_ENV)) delete process.env[key];
});

/* =========================================================
   Date: planurile REALE din config; TVA neplătitor implicit.
   a1 = 100 lei, a2 = 50, a3 = 80 (vendor A); b1 = 80 (vendor B). Transport 15 lei / magazin.
========================================================= */

const DAY = 86400000;
const days = (n) => new Date(Date.now() + n * DAY);
const planRow = (code) => ({ id: `plan-${code}`, ...SUBSCRIPTION_PLAN_DEFINITIONS.find((p) => p.code === code) });

function setPlan(vendorId, code, extra = {}) {
  const t = db.__tables;
  t.vendorSubscription = t.vendorSubscription.filter((s) => s.vendorId !== vendorId);
  if (!code) return;
  t.vendorSubscription.push({
    id: `sub-${vendorId}-${code}`, vendorId, status: "active", startAt: days(-10), createdAt: days(-10), updatedAt: days(-10),
    endAt: days(20), trialEndsAt: null, plan: planRow(code), ...extra,
  });
}

beforeEach(() => {
  db.__tables.subscriptionPlan = ["basic", "pro", "business"].map(planRow);
  db.__tables.vendor.find((v) => v.id === "vendor-a").referralCode = "atelier-a";
  for (const v of ["vendor-a", "vendor-b", "vendor-c"]) setPlan(v, "basic");
});

const snapshots = () => db.__tables.shipmentCommissionSnapshot || [];
const snapshotOf = (vendorId) => snapshots().find((s) => s.shipmentId === byVendor(vendorId).id);
const ok = (res) => { assert.equal(res.status, 200, JSON.stringify(res.body)); return res.body.orderId || db.__tables.order.at(-1).id; };
const vendorOrders = () => import("./vendorOrdersRoutes.js");
const OWN = { referralCodes: [{ code: "atelier-a", at: Date.now() }] };

/* ---------- procente pe plan, Artfest / proprii, COD = CARD ---------- */

for (const [code, artfestBps, ownBps] of [["basic", 1200, 500], ["pro", 500, 0], ["business", 300, 0]]) {
  for (const paymentMethod of ["COD", "CARD"]) {
    for (const own of [false, true]) {
      const bps = own ? ownBps : artfestBps;
      test(`${code} / ${paymentMethod} / ${own ? "comandă proprie" : "comandă Artfest"} -> ${bps / 100}%`, async () => {
        setPlan("vendor-a", code);
        const place = own ? placeUser : placeGuest;
        const orderId = ok(await place({ items: items("a1", "a2"), paymentMethod, ...(own ? OWN : {}) }));

        const s = byVendor("vendor-a");
        const fixed = snapshotOf("vendor-a");
        assert.equal(snapshots().length, 1);
        assert.deepEqual(
          [fixed.orderId, fixed.vendorId, fixed.serviceId, fixed.planCode, fixed.planId, fixed.orderChannel, fixed.attributionSource],
          [orderId, "vendor-a", "svc-vendor-a", code, `plan-${code}`, own ? "OWN" : "ARTFEST", own ? "OWN_LINK" : "ARTFEST"]
        );
        assert.deepEqual([fixed.artfestOrdersBps, fixed.ownOrdersBps, fixed.commissionBps], [artfestBps, ownBps, bps]);
        assert.equal(fixed.rulesVersion, COMMISSION_RULES_VERSION);
        assert.equal(s.vendorReferralCommissionOverrideBps, own ? ownBps : null);

        // baza = 150 lei produse; transportul (15 lei, încasat separat) nu intră
        assert.equal(Number(s.price), 15);
        assert.deepEqual([fixed.commissionBaseGross, fixed.commissionBase], [150, 150]);
        assert.equal(fixed.commissionNet, (150 * bps) / 10000);

        if (paymentMethod === "CARD") await cardDeliverAndBook(orderId);
        else await deliverAndBook();

        const [sale, ...extra] = saleOf(s);
        assert.equal(extra.length, 0);
        assert.deepEqual([Number(sale.itemsNet), Number(sale.commissionNet), Number(sale.vendorNet)], [150, fixed.commissionNet, fixed.vendorNet]);
        assert.deepEqual([sale.meta.commissionBps, sale.meta.planCode, sale.meta.planCommissionBps], [bps, code, artfestBps]);
      });
    }
  }
}

/* ---------- planul efectiv la plasare ---------- */

test("expirat, past_due sau fără abonament -> Basic 12% / 5%, identic COD și CARD, fără nicio scriere în abonamente", async () => {
  const cases = { "fără abonament": [null], expirat: ["pro", { endAt: days(-1) }], past_due: ["business", { status: "past_due" }] };
  for (const [label, args] of Object.entries(cases)) {
    for (const paymentMethod of ["COD", "CARD"]) {
      for (const [extra, expected] of [[{}, 12], [OWN, 5]]) {
        seed();
        db.__tables.subscriptionPlan = [planRow("basic")];
        db.__tables.vendor.find((v) => v.id === "vendor-a").referralCode = "atelier-a";
        setPlan("vendor-a", ...args);
        const before = JSON.stringify(db.__tables.vendorSubscription);

        const orderId = ok(await placeGuest({ items: items("a1"), paymentMethod, ...extra }));
        if (paymentMethod === "CARD") await cardDeliverAndBook(orderId);
        else await deliverAndBook();

        assert.equal(snapshotOf("vendor-a").planCode, "basic", label);
        assert.equal(Number(saleOf(byVendor("vendor-a"))[0].commissionNet), expected, `${label} ${paymentMethod}`);
        assert.equal(JSON.stringify(db.__tables.vendorSubscription), before);
      }
    }
  }
});

test("anulat la final de perioadă: Pro se aplică, iar logarea vendorului nu îi închide abonamentul", async () => {
  setPlan("vendor-a", "pro", { status: "canceled_at_period_end", endAt: days(3) });
  const { ensureBasicSubscriptionForVendor } = await import("./subscriptionRoutes.js");

  const current = await ensureBasicSubscriptionForVendor("vendor-a");
  assert.equal(current.plan.code, "pro");
  const subs = db.__tables.vendorSubscription.filter((s) => s.vendorId === "vendor-a");
  assert.deepEqual(subs.map((s) => s.status), ["canceled_at_period_end"]);

  ok(await placeGuest({ items: items("a1") }));
  assert.equal(snapshotOf("vendor-a").commissionNet, 5);
});

/* ---------- schimbări DUPĂ plasare ---------- */

test("upgrade, downgrade, expirare, TVA nou, campanie modificată după plasare -> comisionul rămâne cel de la plasare", async () => {
  const changes = {
    upgrade: () => setPlan("vendor-a", "business"),
    "fără abonament": () => setPlan("vendor-a", null),
    "procente noi în plan": () => { db.__tables.vendorSubscription.find((s) => s.vendorId === "vendor-a").plan.commissionBps = 2000; },
    "devine plătitor de TVA": () => { db.__tables.vendorBilling = [{ vendorId: "vendor-a", vatStatus: "payer", vatRate: "21" }]; },
    "campania nu mai conține produsul": () => { db.__tables.vendorCampaign[0].products = []; },
  };
  for (const [label, change] of Object.entries(changes)) {
    for (const paymentMethod of ["COD", "CARD"]) {
      seed();
      db.__tables.subscriptionPlan = [planRow("basic")];
      setPlan("vendor-a", "basic");
      const orderId = ok(await placeGuest({ items: items("a1", "a2"), paymentMethod, campaignSlugs: ["toamna-a"] }));
      // a1: 100 × 12%; a2 în campanie (-10% suportat de vendor): 45 × 5%
      const before = JSON.stringify(snapshots());
      assert.equal(snapshotOf("vendor-a").commissionNet, 14.25);
      assert.deepEqual([snapshotOf("vendor-a").orderChannel, snapshotOf("vendor-a").attributionSource, snapshotOf("vendor-a").commissionBps], ["MIXED", "OWN_CAMPAIGN", null]);

      change();
      const { computeVendorEarningForShipment } = await vendorOrders();
      const preview = await computeVendorEarningForShipment({
        vendorId: "vendor-a", shipmentId: byVendor("vendor-a").id,
        plan: { code: "x", commissionBps: 9000 }, billing: { vatStatus: "payer", vatRate: "21" },
      });
      assert.equal(preview.commissionNet, 14.25, `preview: ${label}`);

      if (paymentMethod === "CARD") await cardDeliverAndBook(orderId);
      else await deliverAndBook();
      assert.equal(Number(saleOf(byVendor("vendor-a"))[0].commissionNet), 14.25, `${paymentMethod}: ${label}`);
      assert.equal(JSON.stringify(snapshots()), before, "snapshot-ul nu se rescrie");
    }
  }
});

test("TVA: baza și comisionul sunt fără TVA, identic COD și CARD", async () => {
  for (const paymentMethod of ["COD", "CARD"]) {
    seed();
    setPlan("vendor-a", "basic");
    db.__tables.vendorBilling = [{ vendorId: "vendor-a", vatStatus: "payer", vatRate: "21%" }];
    const orderId = ok(await placeGuest({ items: items("a1"), paymentMethod }));
    const fixed = snapshotOf("vendor-a");
    assert.deepEqual([fixed.vatRate, fixed.commissionBaseGross, fixed.commissionBase, fixed.commissionNet], [21, 100, 82.64, 9.92]);
    if (paymentMethod === "CARD") await cardDeliverAndBook(orderId);
    else await deliverAndBook();
    assert.deepEqual([Number(saleOf(byVendor("vendor-a"))[0].itemsNet), Number(saleOf(byVendor("vendor-a"))[0].commissionNet)], [82.64, 9.92]);
  }
});

/* ---------- atribuire ---------- */

test("cod de reducere propriu -> OWN_DISCOUNT_CODE, pe prețul redus; Pro 0%, Basic 5%", async () => {
  for (const [code, commission] of [["basic", 4], ["pro", 0]]) {
    seed();
    setPlan("vendor-a", code);
    setPlan("vendor-b", "basic");
    db.__tables.discountCode = [{
      id: "dc", code: "AL20", ownerType: "VENDOR", vendorId: "vendor-a", influencerId: null, scope: "SELECTED_PRODUCTS", vendorCollectionId: null,
      discountType: "PERCENT", discountPercent: 20, discountAmountCents: null, currency: "RON", minimumOrderCents: null, maxDiscountCents: null,
      fundingSource: "VENDOR", platformFundingBps: 0, vendorFundingBps: 10000, status: "ACTIVE", isActive: true, startsAt: null, endsAt: null,
      usageLimit: null, usageLimitPerUser: null, usedCount: 0,
    }];
    db.__tables.discountCodeProduct = [{ discountCodeId: "dc", productId: "a1", createdAt: new Date() }];

    ok(await placeGuest({ items: items("a1", "b1"), discountCode: "AL20" }));
    const a = snapshotOf("vendor-a");
    assert.deepEqual(
      [a.attributionSource, a.orderChannel, a.commissionBaseGross, a.vendorDiscountGross, a.commissionBase, a.commissionNet],
      ["OWN_DISCOUNT_CODE", "OWN", 100, 20, 80, commission]
    );
    // codul lui A nu face proprie comanda de la B
    assert.deepEqual([snapshotOf("vendor-b").attributionSource, snapshotOf("vendor-b").commissionNet], ["ARTFEST", 9.6]);
  }
});

test("multi-vendor: linkul lui A e comandă proprie doar la A; la B e recomandare, cu procentul planului lui B", async () => {
  setPlan("vendor-a", "pro");
  setPlan("vendor-b", "business");
  const orderId = ok(await placeGuest({ items: items("a1", "b1"), paymentMethod: "CARD", ...OWN }));
  const a = snapshotOf("vendor-a");
  const b = snapshotOf("vendor-b");
  assert.deepEqual([a.planCode, a.attributionSource, a.commissionNet], ["pro", "OWN_LINK", 0]);
  assert.deepEqual([b.planCode, b.attributionSource, b.orderChannel, b.commissionNet], ["business", "VENDOR_REFERRAL", "ARTFEST", 2.4]);
  await cardDeliverAndBook(orderId);
  assert.deepEqual(["vendor-a", "vendor-b"].map((v) => Number(saleOf(byVendor(v))[0].commissionNet)), [0, 2.4]);
});

test("două magazine ale aceluiași vendor: câte un snapshot per magazin, totalul CARD = suma lor", async () => {
  const a3 = db.__tables.product.find((p) => p.id === "a3");
  a3.priceCents = 3333;
  a3.serviceId = "svc-vendor-a-2";
  a3.service = { ...a3.service, id: "svc-vendor-a-2", title: "Magazin 2" };
  SELECTIONS["svc-vendor-a-2"] = { method: "COURIER" };

  const orderId = ok(await placeGuest({ items: items("a1", "a3"), paymentMethod: "CARD" }));
  assert.deepEqual(snapshots().map((s) => [s.serviceId, s.commissionNet]).sort(), [["svc-vendor-a", 12], ["svc-vendor-a-2", 4]]);
  await cardDeliverAndBook(orderId);
  for (const s of shipments()) {
    assert.equal(Number(saleOf(s)[0].commissionNet), snapshots().find((x) => x.shipmentId === s.id).commissionNet);
  }
});

test("influencer: rămâne comandă Artfest chiar dacă există și linkul propriu al magazinului", async () => {
  setPlan("vendor-a", "pro");
  ok(await placeGuest({ items: items("a1"), referralCodes: [{ code: "atelier-a", at: Date.now() }, { code: REF, at: Date.now() - 1000 }] }));
  assert.deepEqual([snapshotOf("vendor-a").attributionSource, snapshotOf("vendor-a").commissionNet], ["INFLUENCER", 5]);
});

test("manipulare din client: procente, plan, sursă sau coduri false nu schimbă comisionul", async () => {
  const forged = {
    commissionBps: 0, ownOrdersBps: 0, planCode: "business", attributionSource: "OWN_LINK", orderChannel: "OWN", isOwnOrder: true,
    vendorReferralCommissionOverrideBps: 0, campaignCommissionBps: 0, commissionSnapshot: { commissionNet: 0 },
    vendorReferralAttribution: "token.fals.x", vendorCollectionAttribution: "token.fals.y", campaignAttribution: { "vendor-a": "token.fals.z" },
  };
  const post = (extra) =>
    fetch(`${baseUrl}/api/checkout/guest/place`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ items: items("a1").map((i) => ({ ...i, commissionBps: 0, price: 1 })), ...body({ paymentMethod: "COD" }), ...forged, ...extra }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

  for (const extra of [
    {},
    { referralCodes: [{ code: "nu-exista", at: Date.now() }] },
    { vendorCollectionSlugs: [{ slug: "nu-exista", at: Date.now() + 999 * DAY }], campaignSlugs: ["nu-exista"] },
    { referralCodes: [{ code: "atelier-c", at: Date.now() }] }, // codul ALTUI vendor nu face comanda proprie
  ]) {
    db.__tables.shipment = undefined;
    seed();
    setPlan("vendor-a", "basic");
    ok(await post(extra));
    const s = snapshotOf("vendor-a");
    assert.deepEqual([s.planCode, s.orderChannel, s.commissionBps, s.commissionNet], ["basic", "ARTFEST", 1200, 12], JSON.stringify(extra));
  }
});

test("comandă manuală a vendorului: comisionul standard al planului, fixat la creare", async () => {
  setPlan("vendor-a", "basic");
  currentUser = { id: "user-vendor-a", role: "VENDOR", vendorId: "vendor-a" };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { ...currentUser, sub: currentUser.id }; next(); });
  app.use("/api/vendor", (await vendorOrders()).default);
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, r));
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/vendor/orders/manual`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ customer: { name: "X" }, address: {}, items: [{ title: "Vază", qty: 2, price: 50 }], shippingPrice: 20 }),
    });
    assert.equal(res.status, 201, await res.text());
  } finally {
    await new Promise((r) => srv.close(r));
  }
  assert.deepEqual([snapshotOf("vendor-a").attributionSource, snapshotOf("vendor-a").commissionBase, snapshotOf("vendor-a").commissionNet], ["VENDOR_MANUAL", 100, 12]);
});

/* ---------- retur, anulare ---------- */

test("retur integral după schimbarea planului: se reversează exact sumele vânzării, o singură dată", async () => {
  setPlan("vendor-a", "pro");
  ok(await placeGuest({ items: items("a1") }));
  await deliverAndBook();
  setPlan("vendor-a", null);
  const s = byVendor("vendor-a");
  const { ensureRefundLedgerEntry } = await vendorOrders();
  for (let i = 0; i < 2; i++) await ensureRefundLedgerEntry({ vendorId: "vendor-a", shipmentId: s.id });

  const refunds = db.__tables.vendorEarningEntry.filter((e) => e.type === "REFUND");
  assert.deepEqual(refunds.map((r) => [r.itemsNet, r.commissionNet, r.vendorNet]), [[-100, -5, -95]]);
});

test("anulare înainte de livrare (COD): fără vânzare, deci fără comision și fără REFUND", async () => {
  ok(await placeGuest({ items: items("a1") }));
  const { ensureRefundLedgerEntry } = await vendorOrders();
  assert.equal(await ensureRefundLedgerEntry({ vendorId: "vendor-a", shipmentId: byVendor("vendor-a").id }), null);
  assert.equal((db.__tables.vendorEarningEntry || []).length, 0);
});

/* ---------- comenzi istorice, fără snapshot ---------- */

// o comandă plasată înainte de migrație: aceleași date, fără snapshot
async function placeLegacy(extra, placedAt) {
  const orderId = ok(await placeGuest(extra));
  db.__tables.shipmentCommissionSnapshot.length = 0;
  for (const row of [...db.__tables.order, ...shipments()]) row.createdAt = placedAt;
  return orderId;
}

test("istoric fără SALE: planul de la data comenzii, COD = CARD; nu se creează snapshot retroactiv", async () => {
  for (const paymentMethod of ["COD", "CARD"]) {
    seed();
    db.__tables.subscriptionPlan = [planRow("basic")];
    setPlan("vendor-a", "basic", { startAt: days(-100), createdAt: days(-100) });
    const orderId = await placeLegacy({ items: items("a1"), paymentMethod }, days(-5));
    // upgrade după comandă
    db.__tables.vendorSubscription.push({ id: "new", vendorId: "vendor-a", status: "active", startAt: days(-1), createdAt: days(-1), endAt: days(20), plan: planRow("pro") });

    if (paymentMethod === "CARD") await cardDeliverAndBook(orderId);
    else await deliverAndBook();
    assert.equal(Number(saleOf(byVendor("vendor-a"))[0].commissionNet), 12, paymentMethod);
    assert.equal(snapshots().length, 0);
  }
});

test("istoric cu own-sale 5% deja scris pe comandă: rămâne 5% și după trecerea la Pro (0%)", async () => {
  await placeLegacy({ items: items("a1"), ...OWN }, days(-5));
  setPlan("vendor-a", "pro", { startAt: days(-1) });
  await deliverAndBook();
  assert.equal(Number(saleOf(byVendor("vendor-a"))[0].commissionNet), 5);
});

test("istoric cu SALE: ledger-ul nu se schimbă, iar rapoartele arată sumele lui", async () => {
  await placeLegacy({ items: items("a1") }, days(-5));
  const s = byVendor("vendor-a");
  db.__tables.vendorEarningEntry = [{
    id: "e1", vendorId: "vendor-a", shipmentId: s.id, orderId: s.orderId, type: "SALE", currency: "RON",
    itemsNet: 100, commissionNet: 10, vendorNet: 90, meta: { commissionBps: 1000 },
  }];
  const before = JSON.stringify(db.__tables.vendorEarningEntry);
  await deliverAndBook();
  const { getFixedEarningForShipment } = await vendorOrders();
  const report = await getFixedEarningForShipment({ vendorId: "vendor-a", shipmentId: s.id });
  assert.deepEqual([report.commissionNet, report.vendorNet], [10, 90]);
  assert.equal(JSON.stringify(db.__tables.vendorEarningEntry), before);
});

test("snapshot fără linii de produs -> eroare, nu comision 0", async () => {
  const { buildCommissionSnapshot } = await import("../services/commissionSnapshot.js");
  for (const list of [undefined, []]) assert.throws(() => buildCommissionSnapshot({ shipment: {}, items: list, terms: {} }), /items_missing/);
});

test("tabelul lipsă (migrație neaplicată) la citire -> comandă fără snapshot; alte erori nu se ascund", async () => {
  const { loadSnapshotEarnings } = await import("../services/commissionSnapshot.js");
  const failing = (code) => ({ shipmentCommissionSnapshot: { findMany: async () => { throw Object.assign(new Error(code), { code }); } } });
  assert.equal((await loadSnapshotEarnings(["x"], { db: failing("P2021") })).size, 0);
  assert.equal((await loadSnapshotEarnings(["x"], { db: {} })).size, 0);
  await assert.rejects(loadSnapshotEarnings(["x"], { db: failing("P1001") }), /P1001/);
});

test("beneficiul afișat pentru comenzi proprii folosește planul comenzii, nu pe cel curent", async () => {
  ok(await placeGuest({ items: items("a1"), ...OWN }));
  const e = await import("../services/vendorReferralEarnings.js");
  setPlan("vendor-a", "business");
  assert.equal(await e.getVendorOwnSaleEstimatedBenefit("vendor-a"), 7); // 12% - 5% din 100
  await deliverAndBook();
  assert.equal((await e.getVendorOwnSaleConfirmedTotals("vendor-a")).confirmedBenefitAmount, 7);
});

test("istoric, vânzător fără abonament: regula nouă de 12% nu se aplică; rămâne condiția de la data comenzii, COD = CARD", async () => {
  const cases = [
    // fără niciun abonament atunci (Basic creat abia după comandă) -> 0%, ca înainte
    [[["basic", { startAt: days(-1), createdAt: days(-1) }]], 0, true],
    [[], 0, true],
    // abonament expirat înainte de comandă -> procentul acelui plan
    [[["pro", { status: "expired", startAt: days(-60), createdAt: days(-60), endAt: days(-30) }]], 5, undefined],
  ];
  for (const [subs, expected, flagged] of cases) {
    for (const paymentMethod of ["COD", "CARD"]) {
      seed();
      db.__tables.subscriptionPlan = [planRow("basic")];
      setPlan("vendor-a", null);
      for (const [code, extra] of subs) setPlan("vendor-a", code, extra);
      const orderId = await placeLegacy({ items: items("a1"), paymentMethod }, days(-5));
      if (paymentMethod === "CARD") await cardDeliverAndBook(orderId);
      else await deliverAndBook();
      const [sale] = saleOf(byVendor("vendor-a"));
      assert.equal(Number(sale.commissionNet), expected, paymentMethod);
      if (paymentMethod === "COD") assert.equal(sale.meta.isHistoricalWithoutPlan, flagged);
    }
  }
});

/* ---------- reduceri finanțate de Artfest ---------- */

// cod Artfest -20% pe toate produsele, suportat în proporția dată de Artfest
function artfestCode(platformBps = 10000) {
  db.__tables.discountCode = [{
    id: "dc-af", code: "ARTFEST20", ownerType: "PLATFORM", vendorId: null, influencerId: null, scope: "ALL_PRODUCTS", vendorCollectionId: null,
    discountType: "PERCENT", discountPercent: 20, discountAmountCents: null, currency: "RON", minimumOrderCents: null, maxDiscountCents: null,
    fundingSource: platformBps === 10000 ? "PLATFORM" : platformBps === 0 ? "VENDOR" : "SHARED",
    platformFundingBps: platformBps, vendorFundingBps: 10000 - platformBps, status: "ACTIVE", isActive: true,
    startsAt: null, endsAt: null, usageLimit: null, usageLimitPerUser: null, usedCount: 0,
  }];
  return { discountCode: "ARTFEST20" };
}

for (const paymentMethod of ["COD", "CARD"]) {
  test(`${paymentMethod}: reducerea Artfest nu scade venitul vânzătorului, la orice comision`, async () => {
    rulesOn("DISCOUNT"); // regula nouă, testată PORNITĂ (implicit oprită: config/financialRules.js)
    // a1 = 100 lei, clientul plătește 80; vânzătorul primește cât ar fi primit din 100
    for (const [plan, own, vendorNet] of [["basic", false, 88], ["basic", true, 95], ["pro", false, 95], ["pro", true, 100], ["business", false, 97]]) {
      setPlan("vendor-a", plan);
      for (const t of ["order", "shipment", "shipmentItem", "vendorEarningEntry", "shipmentCommissionSnapshot"]) if (db.__tables[t]) db.__tables[t].length = 0;
      const orderId = ok(await placeGuest({ items: items("a1"), paymentMethod, ...artfestCode(), ...(own ? OWN : {}) }));
      assert.equal(Number(itemsOf(byVendor("vendor-a"))[0].platformDiscountAmount), 20);
      if (paymentMethod === "CARD") await cardDeliverAndBook(orderId);
      else await deliverAndBook();
      const [sale] = saleOf(byVendor("vendor-a"));
      assert.deepEqual([Number(sale.itemsNet), Number(sale.vendorNet), Number(sale.commissionNet)], [80, vendorNet, 80 - vendorNet], `${plan} ${own}`);
      assert.equal(snapshotOf("vendor-a").vendorNet, vendorNet);
    }
  });
}

test("reducerea vânzătorului rămâne a lui; cea împărțită, pe părți", async () => {
  rulesOn("DISCOUNT"); // regula nouă, testată PORNITĂ (implicit oprită: config/financialRules.js)
  setPlan("vendor-a", "pro");
  ok(await placeGuest({ items: items("a1"), ...artfestCode(0) }));
  assert.equal(snapshotOf("vendor-a").vendorNet, 76); // 80 - 5%
  snapshots().length = 0; db.__tables.shipment.length = 0;
  ok(await placeGuest({ items: items("a1"), ...artfestCode(5000) }));
  assert.equal(snapshotOf("vendor-a").vendorNet, 85.5); // (80 + 10 de la Artfest) - 5%
});

test("reducere Artfest peste comision: influencerul primește 0, nu o sumă negativă", async () => {
  rulesOn("DISCOUNT"); // regula nouă, testată PORNITĂ (implicit oprită: config/financialRules.js)
  setPlan("vendor-a", "pro");
  ok(await placeGuest({ items: items("a1"), ...artfestCode(), referralCodes: ref(REF) }));
  await deliverAndBook();
  assert.equal(Number(saleOf(byVendor("vendor-a"))[0].commissionNet), -15);
  assert.equal((db.__tables.influencerEarningEntry || []).reduce((t, e) => t + Number(e.earningNet), 0), 0);
});

test("comanda veche, fără snapshot, păstrează regula de atunci pentru reducerea Artfest (plafon la comision)", async () => {
  setPlan("vendor-a", "pro", { startAt: days(-50), createdAt: days(-50) });
  await placeLegacy({ items: items("a1"), ...artfestCode() }, days(-5));
  await deliverAndBook();
  assert.deepEqual([Number(saleOf(byVendor("vendor-a"))[0].commissionNet), Number(saleOf(byVendor("vendor-a"))[0].vendorNet)], [0, 80]);
});

/* ---------- retururi parțiale ---------- */

const admin = async (orderId, action, shipmentId) => {
  currentUser = { id: "admin-1", role: "ADMIN" };
  const res = await fetch(`${baseUrl}/api/admin/orders/${orderId}/${action}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shipmentId }),
  });
  return { status: res.status, body: await res.json() };
};

let returnSeq = 0;
function addReturn(s, quantities, status = "CLOSED") {
  const row = {
    id: `rr-${++returnSeq}`, orderId: s.orderId, vendorId: s.vendorId, originalShipmentId: s.id, status, createdAt: new Date(Date.now() + returnSeq),
    items: Object.entries(quantities).map(([productId, qty]) => ({ shipmentItemId: itemsOf(s).find((i) => i.productId === productId).id, productId, qty })),
  };
  (db.returnRequest, db.__tables.returnRequest).push(row);
  return row;
}
const refundsOf = (s, table = "vendorEarningEntry") => (db.__tables[table] || []).filter((e) => e.type === "REFUND" && e.meta.refShipmentId === s.id);
const total = (rows, field) => Math.round(rows.reduce((t, r) => t + Number(r[field] || 0), 0) * 100) / 100 + 0; // + 0: fără -0

test("COD: retur pe bucăți, după schimbarea planului, TVA-ului și campaniei -> doar cantitățile returnate, cu datele de la plasare", async () => {
  db.__tables.vendorBilling = [{ vendorId: "vendor-a", vatStatus: "payer", vatRate: "21" }];
  const orderId = ok(await placeGuest({ items: [{ productId: "a1", qty: 3 }, { productId: "a2", qty: 1 }], campaignSlugs: ["toamna-a"] }));
  await deliverAndBook();
  const s = byVendor("vendor-a");
  const [sale] = saleOf(s);
  const before = JSON.stringify([sale, snapshots()]);
  // a1: 300 la 12%; a2: 45 la 5% (campanie), totul fără TVA 21%
  assert.equal(Number(sale.commissionNet), 31.61);

  setPlan("vendor-a", "business");
  db.__tables.vendorBilling[0].vatRate = "9";
  db.__tables.vendorCampaign[0].products = [{ productId: "a1" }];

  addReturn(s, { a1: 1 });
  addReturn(s, { a2: 1 }, "APPROVED"); // încă neprimit
  for (let i = 0; i < 2; i++) await admin(orderId, "return-cod-correction", s.id);
  assert.deepEqual(refundsOf(s).map((r) => [r.itemsNet, r.commissionNet]), [[-82.64, -9.92]]); // 100/1,21 × 12%
  assert.equal(byVendor("vendor-a").status, "DELIVERED");

  db.__tables.returnRequest[1].status = "CLOSED";
  assert.equal((await admin(orderId, "return-cod-correction", s.id)).status, 200);
  assert.equal(refundsOf(s)[1].commissionNet, -1.86); // 45/1,21 × 5%
  assert.equal(JSON.stringify([saleOf(s)[0], snapshots()]), before);

  // restul coletului -> totalul e exact vânzarea
  addReturn(s, { a1: 2 });
  assert.equal((await admin(orderId, "return-cod-correction", s.id)).status, 200);
  assert.equal((await admin(orderId, "return-cod-correction", s.id)).body.reason, "already_corrected");
  for (const field of ["itemsNet", "commissionNet", "vendorNet"]) assert.equal(total([sale, ...refundsOf(s)], field), 0, field);
  assert.equal(byVendor("vendor-a").status, "RETURNED");
});

test("retur parțial cu reducere Artfest: se întoarce și partea suportată de Artfest, doar pentru produsul returnat", async () => {
  rulesOn("DISCOUNT"); // regula nouă, testată PORNITĂ (implicit oprită: config/financialRules.js)
  setPlan("vendor-a", "pro");
  const orderId = ok(await placeGuest({ items: items("a1", "a2"), ...artfestCode(), ...OWN }));
  await deliverAndBook();
  const s = byVendor("vendor-a");
  assert.equal(Number(saleOf(s)[0].commissionNet), -30); // 0% și 30 lei reducere Artfest
  addReturn(s, { a1: 1 });
  await admin(orderId, "return-cod-correction", s.id);
  assert.deepEqual(refundsOf(s).map((r) => [r.itemsNet, r.commissionNet, r.vendorNet]), [[-80, 20, -100]]);
});

test("retur parțial: influencerul și vânzătorul care a recomandat pierd doar partea produselor returnate", async () => {
  for (const [code, table, [full, kept]] of [[REF, "influencerEarningEntry", [9, 6]], ["atelier-b", "vendorReferralEarningEntry", [3.6, 2.4]]]) {
    seed();
    setPlan("vendor-a", "basic");
    const orderId = ok(await placeGuest({ items: items("a1", "a2"), referralCodes: ref(code) }));
    await deliverAndBook();
    const s = byVendor("vendor-a");
    const [sale] = db.__tables[table];
    assert.equal(Number(sale.earningNet), full);
    addReturn(s, { a2: 1 });
    await admin(orderId, "return-cod-correction", s.id);
    assert.equal(total([sale, ...refundsOf(s, table)], "earningNet"), kept);
    addReturn(s, { a1: 1 });
    await admin(orderId, "return-cod-correction", s.id);
    assert.equal(total([sale, ...refundsOf(s, table)], "earningNet"), 0);
  }
});

test("cantitate cerută de două ori în retururi diferite -> plafonată la ce s-a livrat", async () => {
  const orderId = ok(await placeGuest({ items: items("a1", "a2") }));
  await deliverAndBook();
  const s = byVendor("vendor-a");
  addReturn(s, { a1: 1 });
  addReturn(s, { a1: 1 });
  await admin(orderId, "return-cod-correction", s.id);
  assert.equal(total(refundsOf(s), "commissionNet"), -12);
});

test("comandă veche: retur parțial doar când procentul pe produs e sigur; altfel se oprește, fără scriere", async () => {
  setPlan("vendor-a", "basic", { startAt: days(-50), createdAt: days(-50) });
  for (const [extra, status] of [[{}, 200], [{ campaignSlugs: ["toamna-a"] }, 409], [artfestCode(), 409]]) {
    for (const t of ["order", "shipment", "shipmentItem", "vendorEarningEntry", "returnRequest"]) if (db.__tables[t]) db.__tables[t].length = 0;
    const orderId = await placeLegacy({ items: items("a1", "a2"), ...extra }, days(-5));
    await deliverAndBook();
    const s = byVendor("vendor-a");
    addReturn(s, { a1: 1 });
    const res = await admin(orderId, "return-cod-correction", s.id);
    assert.equal(res.status, status, JSON.stringify(res.body));
    if (status === 200) assert.equal(refundsOf(s)[0].commissionNet, -12);
    else assert.deepEqual([res.body.reason, refundsOf(s).length], ["historical_commission_unclear", 0]);
  }
});

async function paidCardOrder(...products) {
  const orderId = ok(await placeGuest({ items: items(...products), paymentMethod: "CARD" }));
  await cardDeliverAndBook(orderId);
  Object.assign(db.__tables.order.at(-1), { stripeChargeId: "ch_1" });
  const gross = (v) => 100 * total(saleOf(byVendor(v)).map((e) => e.meta), "gross");
  stripeState.orderId = orderId;
  stripeState.charge = { amount: shipments().reduce((t, s) => t + gross(s.vendorId), 0), refunds: [] };
  // transferul = brutul vânzătorului minus taxa Stripe (2%)
  stripeState.transfers = Object.fromEntries(shipments().map((s) => [`tr_${s.vendorId}`, { amount: Math.round(gross(s.vendorId) * 0.98), reversals: [] }]));
  return orderId;
}

test("CARD: rambursare parțială -> clientul, transferul vânzătorului și comisionul, doar pentru produsul returnat, o singură dată", async () => {
  const orderId = await paidCardOrder("a1", "a2", "b1");
  const s = byVendor("vendor-a");
  addReturn(s, { a2: 1 });

  const results = [await admin(orderId, "return-partial-refund", s.id), await admin(orderId, "return-partial-refund", s.id)];
  assert.deepEqual(results.map((r) => r.status), [200, 409]);
  assert.equal(results[0].body.refundedAmount, 50);
  assert.deepEqual(stripeState.charge.refunds.map((r) => r.amount), [5000]);
  assert.deepEqual(stripeState.transfers["tr_vendor-a"].reversals.map((r) => r.amount), [4900]);
  assert.equal(stripeState.transfers["tr_vendor-b"].reversals.length, 0);
  assert.deepEqual(refundsOf(s).map((r) => [r.itemsNet, r.commissionNet]), [[-50, -6]]);

  // apoi se întorc toate produsele -> refundul integral ia doar restul, inclusiv transportul
  addReturn(s, { a1: 1 });
  addReturn(byVendor("vendor-b"), { b1: 1 });
  const full = await admin(orderId, "return-refund");
  assert.equal(full.status, 200, JSON.stringify(full.body));
  assert.equal(stripeState.charge.refunds.reduce((t, r) => t + r.amount, 0), stripeState.charge.amount);
  for (const shipment of shipments()) {
    assert.equal(total([...saleOf(shipment), ...refundsOf(shipment)], "commissionNet"), 0);
    const t = stripeState.transfers[`tr_${shipment.vendorId}`];
    assert.equal(t.reversals.reduce((sum, r) => sum + r.amount, 0), t.amount);
  }
});

test("CARD: Stripe a reușit, dar ledger-ul nu -> reluarea corectează comisionul fără a doua rambursare", async () => {
  const orderId = await paidCardOrder("a1", "a2");
  const s = byVendor("vendor-a");
  addReturn(s, { a1: 1 });
  const create = db.vendorEarningEntry.create;
  db.vendorEarningEntry.create = async () => { throw new Error("db down"); };
  assert.equal((await admin(orderId, "return-partial-refund", s.id)).body.dbReversalNeedsAttention, true);
  db.vendorEarningEntry.create = create;
  assert.equal((await admin(orderId, "return-partial-refund", s.id)).body.dbReversalNeedsAttention, false);
  assert.equal(stripeState.charge.refunds.length, 1);
  assert.equal(stripeState.transfers["tr_vendor-a"].reversals.length, 1);
  assert.equal(total(refundsOf(s), "commissionNet"), -12);
});

test("CARD: dacă plata nu mai acoperă suma sau procentul nu e sigur, nu se mișcă bani", async () => {
  const orderId = await paidCardOrder("a1", "a2");
  const s = byVendor("vendor-a");
  addReturn(s, { a1: 1 });
  stripeState.charge.refunds.push({ id: "manual", amount: stripeState.charge.amount - 1000, metadata: {} });
  assert.equal((await admin(orderId, "return-partial-refund", s.id)).body.error, "refund_exceeds_payment");
  stripeState.charge.refunds.length = 0;
  snapshots().length = 0;
  saleOf(s)[0].meta.isMixedCommission = true;
  assert.equal((await admin(orderId, "return-partial-refund", s.id)).body.error, "historical_commission_unclear");
  assert.deepEqual([stripeState.charge.refunds.length, stripeState.transfers["tr_vendor-a"].reversals.length, refundsOf(s).length], [0, 0, 0]);
});

/* ---------- facturare și rapoarte ---------- */

test("factura: luna pe minus nu se pierde, se scade o singură dată din următoarea; documentele emise nu se schimbă", async () => {
  rulesOn("CARRY"); // regula nouă, testată PORNITĂ (implicit oprită: config/financialRules.js)
  const { selectCarriedCreditEntries, generateVendorCommissionInvoice } = await import("../services/vendorCommissionInvoiceService.js");
  const entry = (month, commissionNet, extra = {}) => ({
    id: `${month}:${commissionNet}`, vendorId: "vendor-a", type: "SALE", currency: "RON", payoutId: null,
    occurredAt: new Date(`2027-${month}-10T10:00:00Z`), itemsNet: 0, vendorNet: 0, commissionNet, ...extra,
  });
  const ids = (list) => selectCarriedCreditEntries(list).map((e) => e.commissionNet);
  assert.deepEqual(ids([entry("01", -20)]), [-20]);
  assert.deepEqual(ids([entry("01", -20), entry("02", 5)]), [-20, 5]);
  // februarie are propria factură (30 - 20): martie nu mai ia creditul
  assert.deepEqual(ids([entry("01", -20), entry("02", 30)]), []);
  assert.deepEqual(ids([entry("01", 40)]), []); // lună pozitivă nefacturată: rămâne pe factura ei

  const february = [entry("02", 50)];
  db.__tables.vendorBilling = [{ vendorId: "vendor-a" }];
  Object.assign(db.__tables.vendor.find((v) => v.id === "vendor-a"), { billing: {}, earningEntries: february });
  (db.vendorEarningEntry, db.__tables.vendorEarningEntry).push(
    entry("01", -20), ...february,
    entry("01", -7, { payoutId: "facturat" }),
    entry("01", -9, { occurredAt: new Date("2026-11-10T10:00:00Z") }) // dinaintea regulii
  );
  const result = await generateVendorCommissionInvoice({
    vendorId: "vendor-a", periodFrom: new Date("2027-01-31T22:00:00Z"), periodTo: new Date("2027-02-28T22:00:00Z"), dryRun: true,
  });
  assert.deepEqual([result.commissionNet, result.carriedCredit, result.entryCount], [30, -20, 2]);
});

test("raportul de comision = ledger: retur parțial în perioadă și retur pentru o vânzare din altă perioadă", async () => {
  const orderId = ok(await placeGuest({ items: items("a1", "a2") }));
  await deliverAndBook();
  const s = byVendor("vendor-a");
  addReturn(s, { a1: 1 });
  await admin(orderId, "return-cod-correction", s.id);

  const jwt = (await import("jsonwebtoken")).default;
  const token = jwt.sign({ sub: "admin-1", role: "ADMIN" }, process.env.JWT_SECRET);
  const report = async () => {
    const q = new URLSearchParams({ vendorId: "vendor-a", periodFrom: days(-1).toISOString(), periodTo: days(1).toISOString() });
    const res = await fetch(`${baseUrl}/api/admin/billing/vendor-commission-breakdown?${q}`, { headers: { authorization: `Bearer ${token}`, cookie: `token=${token}` } });
    assert.equal(res.status, 200);
    return res.json();
  };
  let r = await report();
  assert.deepEqual([r.summary.commissionNetBilled, r.shipments[0].isPartiallyRefunded, r.shipments[0].isReversed], [6, true, false]);

  saleOf(s)[0].occurredAt = days(-40);
  r = await report();
  assert.deepEqual([r.summary.commissionNetBilled, r.shipments[0].source], [-12, "earlier_period_refund"]);

  const { getFixedEarningForShipment } = await vendorOrders();
  const fixed = await getFixedEarningForShipment({ vendorId: "vendor-a", shipmentId: s.id });
  assert.deepEqual([fixed.itemsNet, fixed.commissionNet, fixed.vendorNet], [50, 6, 44]);
});

/* =========================================================
   Politica de comision unică (2027-01-flat): Basic 5%, Pro 0%, Business 0%, indiferent de proveniență.
   Activarea = meta.commissionPolicy pe planul Basic (scripts/commissionPolicyActivation.mjs).
========================================================= */

const FLAT = "2027-01-flat";
function activateFlat(effectiveFrom = days(-1)) {
  const basic = db.__tables.subscriptionPlan.find((p) => p.code === "basic");
  basic.meta = { ...(basic.meta || {}), commissionPolicy: { version: FLAT, effectiveFrom: effectiveFrom.toISOString() } };
}
const FLAT_BPS = { basic: 500, pro: 0, business: 0 };

for (const [code, bps] of Object.entries(FLAT_BPS)) {
  for (const paymentMethod of ["COD", "CARD"]) {
    for (const own of [false, true]) {
      test(`politica unică: ${code} / ${paymentMethod} / ${own ? "comandă proprie" : "comandă Artfest"} -> ${bps / 100}%`, async () => {
        activateFlat();
        setPlan("vendor-a", code);
        const place = own ? placeUser : placeGuest;
        const orderId = ok(await place({ items: items("a1", "a2"), paymentMethod, ...(own ? OWN : {}) }));
        const s = byVendor("vendor-a");
        const fixed = snapshotOf("vendor-a");
        // atribuirea rămâne pentru statistici, dar nu schimbă procentul
        assert.deepEqual([fixed.orderChannel, fixed.attributionSource], [own ? "OWN" : "ARTFEST", own ? "OWN_LINK" : "ARTFEST"]);
        assert.deepEqual([fixed.artfestOrdersBps, fixed.ownOrdersBps, fixed.commissionBps, fixed.rulesVersion], [bps, bps, bps, FLAT]);
        // baza = 150 lei produse, fără transport
        assert.equal(Number(s.price), 15);
        assert.deepEqual([fixed.commissionBase, fixed.commissionNet, fixed.vendorNet], [150, (150 * bps) / 10000, 150 - (150 * bps) / 10000]);

        if (paymentMethod === "CARD") await cardDeliverAndBook(orderId);
        else await deliverAndBook();
        const [sale, ...extra] = saleOf(s);
        assert.equal(extra.length, 0);
        assert.deepEqual([Number(sale.itemsNet), Number(sale.commissionNet), Number(sale.vendorNet)], [150, fixed.commissionNet, fixed.vendorNet]);
        assert.equal(sale.meta.commissionBps, bps);
      });
    }
  }
}

test("politica unică: campania, codul propriu și colecția nu schimbă procentul; reducerea vânzătorului scade baza", async () => {
  activateFlat();
  // campanie -10% suportată de vânzător pe a2: 100 × 5% + 45 × 5%
  ok(await placeGuest({ items: items("a1", "a2"), campaignSlugs: ["toamna-a"] }));
  let a = snapshotOf("vendor-a");
  assert.deepEqual([a.attributionSource, a.commissionBps, a.commissionBase, a.commissionNet], ["OWN_CAMPAIGN", 500, 145, 7.25]);

  for (const [code, commission] of [["basic", 4], ["pro", 0], ["business", 0]]) {
    seed();
    db.__tables.subscriptionPlan = ["basic", "pro", "business"].map(planRow);
    activateFlat();
    setPlan("vendor-a", code);
    setPlan("vendor-b", "basic");
    db.__tables.discountCode = [{
      id: "dc", code: "AL20", ownerType: "VENDOR", vendorId: "vendor-a", influencerId: null, scope: "SELECTED_PRODUCTS", vendorCollectionId: null,
      discountType: "PERCENT", discountPercent: 20, discountAmountCents: null, currency: "RON", minimumOrderCents: null, maxDiscountCents: null,
      fundingSource: "VENDOR", platformFundingBps: 0, vendorFundingBps: 10000, status: "ACTIVE", isActive: true, startsAt: null, endsAt: null,
      usageLimit: null, usageLimitPerUser: null, usedCount: 0,
    }];
    db.__tables.discountCodeProduct = [{ discountCodeId: "dc", productId: "a1", createdAt: new Date() }];
    ok(await placeGuest({ items: items("a1", "b1"), discountCode: "AL20" }));
    a = snapshotOf("vendor-a");
    assert.deepEqual([a.attributionSource, a.vendorDiscountGross, a.commissionBase, a.commissionNet], ["OWN_DISCOUNT_CODE", 20, 80, commission], code);
    assert.deepEqual([snapshotOf("vendor-b").commissionBps, snapshotOf("vendor-b").commissionNet], [500, 4]);
  }

  // colecția lui A: produsele proprii tot cu procentul planului
  seed();
  db.__tables.subscriptionPlan = ["basic", "pro", "business"].map(planRow);
  activateFlat();
  for (const v of ["vendor-a", "vendor-b", "vendor-c"]) setPlan(v, "basic");
  ok(await placeGuest({ items: items("a1"), vendorCollectionSlugs: vcol() }));
  assert.deepEqual([snapshotOf("vendor-a").commissionBps, snapshotOf("vendor-a").commissionNet], [500, 5]);
});

test("politica unică, coș cu mai mulți vânzători pe planuri diferite: fiecare cu procentul planului său", async () => {
  activateFlat();
  setPlan("vendor-a", "pro");
  setPlan("vendor-b", "business");
  setPlan("vendor-c", "basic");
  const orderId = ok(await placeGuest({ items: items("a1", "b1", "c1"), paymentMethod: "CARD", ...OWN }));
  assert.deepEqual(
    ["vendor-a", "vendor-b", "vendor-c"].map((v) => [snapshotOf(v).planCode, snapshotOf(v).commissionBps, snapshotOf(v).commissionNet]),
    [["pro", 0, 0], ["business", 0, 0], ["basic", 500, 2]]
  );
  assert.equal(snapshotOf("vendor-b").attributionSource, "VENDOR_REFERRAL"); // statistică păstrată
  await cardDeliverAndBook(orderId);
  assert.deepEqual(["vendor-a", "vendor-b", "vendor-c"].map((v) => Number(saleOf(byVendor(v))[0].commissionNet)), [0, 0, 2]);
  // recomandarea lui A: la B (0% comision) nu se naște remunerație; la C (Basic) 20% din 2 lei
  assert.deepEqual(["vendor-b", "vendor-c"].map((v) => total(referralOf(byVendor(v)), "earningNet")), [0, 0.4]);
});

for (const paymentMethod of ["COD", "CARD"]) {
  test(`politica unică / ${paymentMethod}: reducerea Artfest nu scade suma cuvenită vânzătorului`, async () => {
    rulesOn("DISCOUNT"); // regula nouă, testată PORNITĂ (implicit oprită: config/financialRules.js)
    activateFlat();
    for (const [plan, own, vendorNet] of [["basic", false, 95], ["basic", true, 95], ["pro", false, 100], ["pro", true, 100], ["business", false, 100]]) {
      setPlan("vendor-a", plan);
      for (const t of ["order", "shipment", "shipmentItem", "vendorEarningEntry", "shipmentCommissionSnapshot"]) if (db.__tables[t]) db.__tables[t].length = 0;
      const orderId = ok(await placeGuest({ items: items("a1"), paymentMethod, ...artfestCode(), ...(own ? OWN : {}) }));
      if (paymentMethod === "CARD") await cardDeliverAndBook(orderId);
      else await deliverAndBook();
      const [sale] = saleOf(byVendor("vendor-a"));
      assert.deepEqual([Number(sale.itemsNet), Number(sale.vendorNet), Number(sale.commissionNet)], [80, vendorNet, 80 - vendorNet], `${plan} ${own}`);
    }
  });
}

test("politica unică: expirat, past_due după grație sau fără abonament -> Basic 5%; în grație -> planul plătit", async () => {
  const cases = [
    ["fără abonament", [null], 5],
    ["expirat", ["pro", { endAt: days(-5) }], 5],
    ["past_due", ["business", { status: "past_due", endAt: days(-5) }], 5],
    ["în grație (reînnoire Stripe neîncasată)", ["pro", { status: "past_due", endAt: days(-1), stripeSubscriptionId: "sub_x" }], 0],
  ];
  for (const [label, args, expected] of cases) {
    for (const extra of [{}, OWN]) {
      seed();
      db.__tables.subscriptionPlan = ["basic", "pro", "business"].map(planRow);
      db.__tables.vendor.find((v) => v.id === "vendor-a").referralCode = "atelier-a";
      activateFlat();
      setPlan("vendor-a", ...args);
      ok(await placeGuest({ items: items("a1"), ...extra }));
      assert.equal(snapshotOf("vendor-a").commissionNet, expected, label);
    }
  }
});

test("politica unică programată în viitor: comenzile de azi rămân pe politica actuală", async () => {
  activateFlat(days(3));
  ok(await placeGuest({ items: items("a1") }));
  const fixed = snapshotOf("vendor-a");
  assert.deepEqual([fixed.commissionBps, fixed.commissionNet, fixed.rulesVersion], [1200, 12, COMMISSION_RULES_VERSION]);
});

test("după plasare: upgrade, downgrade, expirare sau anularea politicii nu schimbă comisionul comenzii", async () => {
  const changes = {
    upgrade: () => setPlan("vendor-a", "business"),
    downgrade: () => setPlan("vendor-a", "basic"),
    expirare: () => setPlan("vendor-a", null),
    "politica anulată": () => { delete db.__tables.subscriptionPlan.find((p) => p.code === "basic").meta.commissionPolicy; },
  };
  for (const [startPlan, expected] of [["basic", 5], ["pro", 0]]) {
    for (const [label, change] of Object.entries(changes)) {
      for (const paymentMethod of ["COD", "CARD"]) {
        seed();
        db.__tables.subscriptionPlan = ["basic", "pro", "business"].map(planRow);
        activateFlat();
        setPlan("vendor-a", startPlan);
        const orderId = ok(await placeGuest({ items: items("a1"), paymentMethod }));
        const before = JSON.stringify(snapshots());
        change();
        if (paymentMethod === "CARD") await cardDeliverAndBook(orderId);
        else await deliverAndBook();
        assert.equal(Number(saleOf(byVendor("vendor-a"))[0].commissionNet), expected, `${startPlan} ${label} ${paymentMethod}`);
        assert.equal(JSON.stringify(snapshots()), before);
      }
    }
  }
});

test("politica unică nu atinge comenzile istorice: fără snapshot -> regula de la data comenzii", async () => {
  setPlan("vendor-a", "basic", { startAt: days(-50), createdAt: days(-50) });
  await placeLegacy({ items: items("a1") }, days(-5));
  activateFlat(days(-1)); // activată după comandă
  await deliverAndBook();
  assert.equal(Number(saleOf(byVendor("vendor-a"))[0].commissionNet), 12);
  assert.equal(snapshots().length, 0);
});

test("politica unică: comanda plasată pe politica veche rămâne pe ea după activare (inclusiv la retur)", async () => {
  const orderId = ok(await placeGuest({ items: items("a1", "a2") }));
  activateFlat(days(0));
  await deliverAndBook();
  const s = byVendor("vendor-a");
  assert.equal(Number(saleOf(s)[0].commissionNet), 18); // 150 × 12%
  addReturn(s, { a1: 1 });
  await admin(orderId, "return-cod-correction", s.id);
  assert.deepEqual(refundsOf(s).map((r) => r.commissionNet), [-12]);
});

test("politica unică / COD: retur parțial și apoi integral -> doar produsele returnate, apoi totalul zero", async () => {
  activateFlat();
  const orderId = ok(await placeGuest({ items: [{ productId: "a1", qty: 2 }, { productId: "a2", qty: 1 }], campaignSlugs: ["toamna-a"] }));
  await deliverAndBook();
  const s = byVendor("vendor-a");
  const [sale] = saleOf(s);
  assert.equal(Number(sale.commissionNet), 12.25); // (200 + 45) × 5%
  setPlan("vendor-a", "pro"); // upgrade după livrare: returul folosește valorile originale
  addReturn(s, { a1: 1 });
  await admin(orderId, "return-cod-correction", s.id);
  assert.deepEqual(refundsOf(s).map((r) => [r.itemsNet, r.commissionNet]), [[-100, -5]]);
  addReturn(s, { a1: 1, a2: 1 });
  await admin(orderId, "return-cod-correction", s.id);
  for (const field of ["itemsNet", "commissionNet", "vendorNet"]) assert.equal(total([sale, ...refundsOf(s)], field), 0, field);
});

test("politica unică / COD: retur parțial cu reducere Artfest pe Pro -> se întoarce partea Artfest a produsului returnat", async () => {
  rulesOn("DISCOUNT"); // regula nouă, testată PORNITĂ (implicit oprită: config/financialRules.js)
  activateFlat();
  setPlan("vendor-a", "pro");
  const orderId = ok(await placeGuest({ items: items("a1", "a2"), ...artfestCode() }));
  await deliverAndBook();
  const s = byVendor("vendor-a");
  assert.equal(Number(saleOf(s)[0].commissionNet), -30);
  addReturn(s, { a1: 1 });
  await admin(orderId, "return-cod-correction", s.id);
  assert.deepEqual(refundsOf(s).map((r) => [r.itemsNet, r.commissionNet, r.vendorNet]), [[-80, 20, -100]]);
});

test("politica unică / CARD: rambursare parțială -> comisionul doar pentru produsul returnat", async () => {
  activateFlat();
  const orderId = await paidCardOrder("a1", "a2");
  const s = byVendor("vendor-a");
  addReturn(s, { a2: 1 });
  const res = await admin(orderId, "return-partial-refund", s.id);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(refundsOf(s).map((r) => [r.itemsNet, r.commissionNet]), [[-50, -2.5]]);
});

test("politica unică: Pro / Business fără factură de comision cu valoare zero; Basic se facturează la 5%", async () => {
  const { generateVendorCommissionInvoice } = await import("../services/vendorCommissionInvoiceService.js");
  for (const [plan, expected] of [["pro", "SKIPPED_NO_COMMISSION"], ["business", "SKIPPED_NO_COMMISSION"], ["basic", "DRY_RUN"]]) {
    seed();
    db.__tables.subscriptionPlan = ["basic", "pro", "business"].map(planRow);
    activateFlat();
    setPlan("vendor-a", plan);
    ok(await placeGuest({ items: items("a1") }));
    await deliverAndBook();
    const entries = saleOf(byVendor("vendor-a"));
    db.__tables.vendorBilling = [{ vendorId: "vendor-a" }];
    Object.assign(db.__tables.vendor.find((v) => v.id === "vendor-a"), { billing: {}, earningEntries: entries });
    const result = await generateVendorCommissionInvoice({ vendorId: "vendor-a", periodFrom: days(-2), periodTo: days(2), dryRun: true });
    assert.equal(result.status, expected, plan);
    if (plan === "basic") assert.equal(result.commissionNet, 5);
  }
});

/* ---------- comutatoarele financiare OPRITE (implicit): comportamentul din producție ---------- */

for (const paymentMethod of ["COD", "CARD"]) {
  test(`comutator oprit / ${paymentMethod}: reducerea Artfest se scade doar din comision (plafon), fără comision negativ, ca înainte`, async () => {
    // a1 = 100 lei, clientul plătește 80 (20 lei reducere Artfest)
    for (const plan of ["basic", "pro", "business"]) {
      setPlan("vendor-a", plan);
      for (const t of ["order", "shipment", "shipmentItem", "vendorEarningEntry", "shipmentCommissionSnapshot"]) if (db.__tables[t]) db.__tables[t].length = 0;
      const orderId = ok(await placeGuest({ items: items("a1"), paymentMethod, ...artfestCode() }));
      if (paymentMethod === "CARD") await cardDeliverAndBook(orderId);
      else await deliverAndBook();
      const [sale] = saleOf(byVendor("vendor-a"));
      assert.equal(snapshotOf("vendor-a").earning?.platformDiscountRule, "capped", plan);
      assert.ok(Number(sale.commissionNet) >= 0, `${plan}: comisionul nu devine negativ`);
      assert.equal(Math.round((Number(sale.vendorNet) + Number(sale.commissionNet)) * 100) / 100, Number(sale.itemsNet), plan);
    }
  });
}

test("comutator oprit: comanda nouă = același calcul ca o comandă fără snapshot (regula din producție)", async () => {
  setPlan("vendor-a", "pro", { startAt: days(-50), createdAt: days(-50) });
  await placeLegacy({ items: items("a1"), ...artfestCode() }, days(-5));
  await deliverAndBook();
  const legacy = saleOf(byVendor("vendor-a")).map((e) => [Number(e.itemsNet), Number(e.vendorNet), Number(e.commissionNet)]);
  for (const t of ["order", "shipment", "shipmentItem", "vendorEarningEntry", "shipmentCommissionSnapshot"]) if (db.__tables[t]) db.__tables[t].length = 0;
  ok(await placeGuest({ items: items("a1"), ...artfestCode() }));
  await deliverAndBook();
  const current = saleOf(byVendor("vendor-a")).map((e) => [Number(e.itemsNet), Number(e.vendorNet), Number(e.commissionNet)]);
  assert.deepEqual(current, legacy);
});

test("comutator pornit doar pentru reducere: comenzile deja plasate cu „capped” rămân „capped”", async () => {
  setPlan("vendor-a", "pro");
  ok(await placeGuest({ items: items("a1"), ...artfestCode() }));
  const before = { ...snapshotOf("vendor-a") };
  rulesOn("DISCOUNT");
  await deliverAndBook();
  assert.equal(snapshotOf("vendor-a").earning?.platformDiscountRule, "capped");
  assert.equal(snapshotOf("vendor-a").vendorNet, before.vendorNet);
  assert.ok(Number(saleOf(byVendor("vendor-a"))[0].commissionNet) >= 0);
});

test("comutator oprit: factura conține doar luna ei; luna pe minus NU se reportează", async () => {
  const { generateVendorCommissionInvoice } = await import("../services/vendorCommissionInvoiceService.js");
  const entry = (month, commissionNet) => ({
    id: `off-${month}:${commissionNet}`, vendorId: "vendor-a", type: "SALE", currency: "RON", payoutId: null,
    occurredAt: new Date(`2027-${month}-10T10:00:00Z`), itemsNet: 0, vendorNet: 0, commissionNet,
  });
  const february = [entry("02", 50)];
  db.__tables.vendorBilling = [{ vendorId: "vendor-a" }];
  Object.assign(db.__tables.vendor.find((v) => v.id === "vendor-a"), { billing: {}, earningEntries: february });
  (db.vendorEarningEntry, db.__tables.vendorEarningEntry).push(entry("01", -20), ...february);
  const result = await generateVendorCommissionInvoice({
    vendorId: "vendor-a", periodFrom: new Date("2027-01-31T22:00:00Z"), periodTo: new Date("2027-02-28T22:00:00Z"), dryRun: true,
  });
  assert.deepEqual([result.commissionNet, result.carriedCredit, result.entryCount], [50, 0, 1]);
});
