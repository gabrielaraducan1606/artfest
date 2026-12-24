// Abonamente plătite: rutele vânzătorului + webhook-ul REAL (semnătură verificată), cu DB și Stripe
// în memorie (testkit/fakeStripeBilling.js). Timpul e controlat, fără rețea.
//
// Rulare: node --experimental-test-module-mocks --test src/routes/subscriptionBilling.e2e.test.js

Object.assign(process.env, {
  DATABASE_URL: "postgresql://test:test@127.0.0.1:5/x", // niciodată contactat
  STRIPE_SECRET_KEY: "sk_test_fake",
  STRIPE_WEBHOOK_SECRET: "whsec_test",
  NODE_ENV: "test",
});
delete process.env.SUBSCRIPTION_MAINTENANCE_ENABLED;

import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { LAUNCH_OFFER, SUBSCRIPTION_PLAN_DEFINITIONS, stripeProductFor } from "../config/subscriptionPlans.js";
import { addPeriod, createFakeStripeBilling, signedEvent } from "../testkit/fakeStripeBilling.js";
import { FLAT_COMMISSION_POLICY_VERSION } from "../config/commissionPolicy.js";

const DAY = 86400;
const T0 = Date.UTC(2027, 0, 1) / 1000;
const VENDOR = "vendor-1";
// „Setări -> Date facturare” completate integral (inclusiv județ și localitate), cerute la o achiziție nouă
const billingOf = (vendorId) => ({
  vendorId,
  sellerType: "verified_business",
  companyName: "Atelier SRL",
  cui: `RO1${vendorId.at(-1)}`,
  address: "Str. Test 1",
  email: "f@t.test",
  vatStatus: "non_payer",
  county: "București",
  city: "Sector 2",
});
let clock = T0; // secunde
let seq = 0;
const setClock = (t) => {
  clock = t;
  mock.timers.setTime(Math.round(t * 1000));
};
const date = (t) => new Date(t * 1000);

/* ---------- DB ---------- */

const tables = {};
const UNIQUE = {
  vendorSubscription: ["stripeSubscriptionId", "stripeCheckoutSessionId"],
  stripeEvent: ["eventId"],
  subscriptionInvoiceRequest: ["stripeInvoiceId", "invoiceId"],
};
const value = (v) => (v instanceof Date ? v.getTime() : v);
const OPS = {
  in: (a, e) => e.includes(a),
  not: (a, e) => a !== e,
  gt: (a, e) => a > value(e),
  lt: (a, e) => a !== null && a < value(e),
  lte: (a, e) => a <= value(e),
};

const matches = (row, where = {}) =>
  Object.entries(where).every(([key, cond]) => {
    if (key === "OR") return cond.some((w) => matches(row, w));
    if (key === "vendor") return matches(tables.vendor.find((v) => v.id === row.vendorId), cond);
    if (key === "user") return false;
    if (key === "offerCode_vendorId") return matches(row, cond);
    const actual = value(row[key]) ?? null;
    if (!cond || typeof cond !== "object" || cond instanceof Date) return actual === value(cond);
    return Object.entries(cond).every(([op, expected]) => {
      if (!OPS[op]) throw new Error(`operator nesuportat: ${op}`);
      return OPS[op](actual, expected);
    });
  });

function model(name) {
  const withRelations = (row) => {
    if (row && name === "subscriptionInvoiceRequest") {
      const vendor = tables.vendor.find((v) => v.id === row.vendorId);
      return { ...row, vendor, invoice: tables.invoice.find((i) => i.id === row.invoiceId) || null };
    }
    if (!row || name !== "vendorSubscription") return row && { ...row };
    return {
      ...row,
      plan: tables.subscriptionPlan.find((p) => p.id === row.planId),
      vendor: tables.vendor.find((v) => v.id === row.vendorId),
    };
  };
  const find = ({ where, orderBy } = {}) => {
    const rows = tables[name].filter((r) => matches(r, where));
    for (const order of [].concat(orderBy || []).reverse()) {
      const [[field, dir]] = Object.entries(order);
      rows.sort((a, b) => (value(a[field]) - value(b[field])) * (dir === "desc" ? -1 : 1));
    }
    return rows;
  };
  const assertUnique = (data, self) => {
    const fields = UNIQUE[name] || [];
    for (const field of fields) {
      if (data[field] && tables[name].some((r) => r !== self && r[field] === data[field])) {
        throw Object.assign(new Error("unique"), { code: "P2002" });
      }
    }
  };
  // updatedAt diferă la fiecare scriere
  const write = (row, data) => {
    assertUnique(data, row);
    return Object.assign(row, data, { updatedAt: new Date(clock * 1000 + ++seq) });
  };

  const DEFAULTS = {
    subscriptionInvoiceRequest: () => ({ status: "PENDING", attempts: 0, nextAttemptAt: new Date(clock * 1000), history: [], invoiceId: null }),
  };
  const api = {
    findMany: async (q) => find(q).map(withRelations),
    findFirst: async (q) => withRelations(find(q)[0]) || null,
    findUnique: async (q) => withRelations(find(q)[0]) || null,
    create: async ({ data }) => {
      const createdAt = new Date(clock * 1000 + ++seq);
      const row = write({ id: `${name}-${seq}`, createdAt, receivedAt: createdAt, processedAt: null, error: null, ...DEFAULTS[name]?.() }, data);
      tables[name].push(row);
      return withRelations(row);
    },
    update: async ({ where, data }) => withRelations(write(find({ where })[0], data)),
    updateMany: async ({ where, data }) => {
      const rows = find({ where });
      rows.forEach((r) => write(r, data));
      return { count: rows.length };
    },
    count: async (q) => find(q).length,
    groupBy: async () => [],
    upsert: async ({ where, create, update }) => (find({ where })[0] ? api.update({ where, data: update }) : api.create({ data: create })),
    createMany: async ({ data }) => {
      for (const item of data) {
        try {
          await api.create({ data: item });
        } catch (error) {
          if (error.code !== "P2002") throw error; // skipDuplicates
        }
      }
    },
  };
  return api;
}

const db = Object.fromEntries(
  [
    "vendor",
    "vendorSubscription",
    "subscriptionPlan",
    "invoice",
    "stripeEvent",
    "vendorBilling",
    "vendorBillingLocality",
    "subscriptionOffer",
    "subscriptionOfferClaim",
    "subscriptionInvoiceRequest",
  ].map((m) => [m, model(m)])
);
db.$executeRaw = async () => 0;
let queue = Promise.resolve();
// pe rând și cu rollback, ca sub lock-ul real
db.$transaction = (fn) =>
  (queue = queue
    .catch(() => {})
    .then(async () => {
      const before = Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.map((r) => [r, { ...r }])]));
      try {
        return await fn(db);
      } catch (error) {
        for (const [name, rows] of Object.entries(before)) tables[name].splice(0, Infinity, ...rows.map(([r, old]) => Object.assign(r, old)));
        throw error;
      }
    }));

/* ---------- HTTP ---------- */

const fake = createFakeStripeBilling({ getClock: () => clock, setClock });
const { S, stripe, viewSub, lastSub, latestInvoice, payCheckout, renew, payOpenInvoice } = fake;
let server;
let base;
let services;

async function webhook(type, object, { id = `evt_${++seq}`, secret = "whsec_test" } = {}) {
  const { payload, signature } = signedEvent({ id, type, object, secret });
  const res = await fetch(`${base}/api/stripe/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signature },
    body: payload,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function call(method, path, data, user = "user-1") {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { "content-type": "application/json", "x-user": user },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  return { status: res.status, body: await res.json() };
}
const ok = async (...args) => {
  const res = await call(...args);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
const errorOf = async (...args) => {
  const res = await call(...args);
  assert.ok(res.status >= 400, JSON.stringify(res.body));
  return res.body.error;
};

const overview = async () => (await ok("GET", "/billing/subscription")).subscription;
const updated = (sub = lastSub()) => webhook("customer.subscription.updated", viewSub(sub));
const row = (sub = lastSub()) => tables.vendorSubscription.find((r) => r.stripeSubscriptionId === sub.id);

// comisionul care s-ar fixa pe o comandă plasată acum
const terms = async () => {
  const at = (await services.loadCommissionTerms([VENDOR], { db }))(VENDOR);
  return [at.planCode, at.artfestOrdersBps, at.ownOrdersBps];
};
const BASIC = ["basic", 1200, 500];
const PRO = ["pro", 500, 0];
const BUSINESS = ["business", 300, 0];

async function subscribe(plan = "pro", period = "month") {
  await ok("POST", "/billing/checkout", { plan, period });
  const { sub, session } = payCheckout();
  assert.equal((await webhook("checkout.session.completed", session)).status, 200);
  return sub;
}
const CHANGE = "/billing/subscription/change";
async function change(plan, period) {
  const { preview } = await ok("POST", "/billing/subscription/preview", { plan, period });
  return { preview, ...(await ok("POST", CHANGE, { plan, period, prorationDate: preview.prorationDate })) };
}

before(async () => {
  mock.timers.enable({ apis: ["Date"], now: T0 * 1000 });
  mock.method(console, "error", () => {});
  const reg = (path, namedExports) => mock.module(new URL(path, import.meta.url).href, { namedExports });
  reg("../db.js", { prisma: db });
  reg("../lib/stripe.js", { stripe });
  const auth = await import("../api/auth.js?real");
  reg("../api/auth.js", {
    ...auth,
    authRequired: (req, _res, next) => {
      const sub = req.headers["x-user"];
      req.user = { sub, role: sub === "admin" ? "ADMIN" : "VENDOR" };
      next();
    },
    enforceTokenVersion: (_req, _res, next) => next(),
  });

  const app = express();
  app.use("/api/stripe/webhook", express.raw({ type: "*/*" }), (await import("./stripeWebhookRoutes.js")).default);
  app.use(express.json());
  app.use("/api", (await import("./subscriptionRoutes.js")).default);
  app.use("/api/admin", (await import("./adminSubscriptionBillingRoutes.js")).default);
  services = {
    ...(await import("../services/commissionSnapshot.js")),
    ...(await import("../payments/stripe.subscriptions.js")),
    ...(await import("../payments/stripeSubscriptionSync.js")),
    ...(await import("../services/subscriptionInvoices.js")),
    ...(await import("../config/subscriptionInvoicing.js")),
    ...(await import("../lib/smartbill.js")),
  };
  server = http.createServer(app);
  // fără închiderea conexiunilor inactive după 5 s (implicit Node): sub încărcare, fetch refolosea exact atunci
  // conexiunea și primea ECONNRESET. after() le închide pe toate (closeAllConnections).
  server.keepAliveTimeout = 0;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  server.closeAllConnections();
  mock.timers.reset();
});

beforeEach(() => {
  setClock(T0);
  process.env.SUBSCRIPTIONS_TEST_PURCHASE = "true";
  delete process.env.SUBSCRIPTION_INVOICING_MODE;
  fake.reset();
  tables.subscriptionPlan = SUBSCRIPTION_PLAN_DEFINITIONS.map((p) => ({
    ...structuredClone(p),
    id: `plan-${p.code}`,
    stripeProductId: p.priceCents ? `prod_${p.code}` : null,
    stripePriceMonthId: p.priceCents ? fake.addPrice(`${p.code}_month`, "month", p.meta.pricing.monthPriceCents, `prod_${p.code}`) : null,
    stripePriceYearId: p.priceCents ? fake.addPrice(`${p.code}_year`, "year", p.meta.pricing.yearPriceCents, stripeProductFor(`prod_${p.code}`, "year")) : null,
  }));
  tables.subscriptionPlan.push({
    id: "plan-premium",
    code: "premium",
    name: "Premium",
    priceCents: 14900,
    currency: "RON",
    interval: "month",
    isActive: false,
    commissionBps: 500,
    meta: { commissions: { productsBps: 500 } },
    stripePriceMonthId: fake.addPrice("premium_old", "month", 14900),
    stripePriceYearId: null,
  });
  tables.vendor = [
    { id: VENDOR, userId: "user-1", displayName: "Atelier", email: "v@t.test", isActive: true, anonymizedAt: null },
    { id: "vendor-2", userId: "user-2", displayName: "Alt atelier", email: "w@t.test", isActive: true, anonymizedAt: null },
    { id: "vendor-3", userId: "user-3", displayName: "Al treilea", email: "x@t.test", isActive: true, anonymizedAt: null },
  ];
  const yesterday = date(T0 - DAY);
  tables.vendorSubscription = [
    {
      id: "basic-row",
      vendorId: VENDOR,
      planId: "plan-basic",
      status: "active",
      startAt: yesterday,
      createdAt: yesterday,
      updatedAt: yesterday,
      endAt: date(T0 + 3650 * DAY),
      meta: null,
    },
  ];
  tables.invoice = [];
  tables.stripeEvent = [];
  tables.vendorBilling = ["vendor-1", "vendor-2", "vendor-3"].map(billingOf);
  tables.vendorBillingLocality = [];
  tables.subscriptionOffer = [];
  tables.subscriptionOfferClaim = [];
  tables.subscriptionInvoiceRequest = [];
});

/* ---------- cumpărare ---------- */

for (const [plan, period, amount, expected] of [
  ["pro", "month", 14900, PRO],
  ["pro", "year", 149000, PRO],
  ["business", "month", 29900, BUSINESS],
  ["business", "year", 299000, BUSINESS],
]) {
  test(`cumpărare ${plan} / ${period}: activ doar după confirmarea Stripe, fără perioadă gratuită`, async () => {
    await ok("POST", "/billing/checkout", { plan, period });
    const { sub, session } = payCheckout();

    // întoarcerea în aplicație nu activează nimic
    assert.equal((await overview()).plan.code, "basic");
    assert.deepEqual(await terms(), BASIC);

    await webhook("checkout.session.completed", session);
    const view = await overview();
    assert.deepEqual(
      [view.state, view.period, view.nextPaymentCents, view.nextPaymentAt],
      ["active", period, amount, date(sub.periodEnd).toISOString()]
    );
    assert.deepEqual(await terms(), expected);
    assert.equal(row().trialEndsAt, null);
    assert.equal(tables.vendorSubscription[0].status, "active"); // Basic rămâne pentru revenire
  });
}

test("prima plată eșuată: fără acces, fără grație; checkout abandonat -> închis", async () => {
  await ok("POST", "/billing/checkout", { plan: "pro", period: "month" });
  const { sub, session } = payCheckout({ works: false });
  await webhook("invoice.payment_failed", latestInvoice());
  assert.equal(row().status, "pending");
  assert.deepEqual(await terms(), BASIC);

  sub.status = "incomplete_expired";
  await webhook("customer.subscription.deleted", viewSub(sub));
  assert.equal(row().status, "expired");
  assert.equal(latestInvoice().status, "void");

  await ok("POST", "/billing/checkout", { plan: "pro", period: "year" });
  const second = [...S.sessions.values()].at(-1);
  assert.notEqual(second.id, session.id);
  second.status = "expired";
  await webhook("checkout.session.expired", second);
  assert.equal(tables.vendorSubscription.find((r) => r.stripeCheckoutSessionId === second.id).status, "expired");
  assert.deepEqual(await terms(), BASIC);
});

test("browserul nu poate activa un plan: inactiv, cod sau preț greșit, webhook nesemnat, date în plus", async () => {
  delete process.env.SUBSCRIPTIONS_TEST_PURCHASE;
  const pro = tables.subscriptionPlan.find((p) => p.code === "pro");
  for (const plan of ["pro", "business"]) assert.equal(await errorOf("POST", "/billing/checkout", { plan }), "plan_inactive");
  // activ comercial, dar fără jobul care oprește abonamentele neplătite
  pro.isActive = true;
  assert.equal(await errorOf("POST", "/billing/checkout", { plan: "pro" }), "plan_inactive");

  process.env.SUBSCRIPTIONS_TEST_PURCHASE = "true";
  pro.isActive = false;
  for (const bad of [{ plan: "premium" }, { plan: "pro_legacy_5900" }, { plan: "pro", period: "week" }, {}]) {
    assert.equal(await errorOf("POST", "/billing/checkout", bad), "invalid_input");
  }
  pro.stripePriceMonthId = "premium_old"; // preț Stripe vechi pus pe planul nou
  assert.equal(await errorOf("POST", "/billing/checkout", { plan: "pro" }), "plan_not_configured");
  assert.equal(S.sessions.size, 0);
  pro.stripePriceMonthId = "pro_month";

  await ok("POST", "/billing/checkout", { plan: "pro", period: "month", vendorId: "vendor-2", priceCents: 1, status: "active" });
  const session = [...S.sessions.values()][0];
  assert.deepEqual([session.metadata.vendorId, session.line_items[0].price], [VENDOR, "pro_month"]);
  await ok("POST", "/billing/subscription/refresh"); // neplătit: verificarea nu activează
  assert.deepEqual(await terms(), BASIC);

  const { sub } = payCheckout();
  assert.equal((await webhook("customer.subscription.updated", viewSub(sub), { secret: "whsec_alt" })).status, 400);
  assert.deepEqual(await terms(), BASIC);
  sub.metadata.planCode = "business"; // decide prețul plătit, nu metadata
  await updated();
  assert.deepEqual(await terms(), PRO);

  for (const action of ["cancel", "reactivate"]) {
    assert.equal(await errorOf("POST", `/billing/subscription/${action}`, null, "user-2"), "no_paid_subscription");
  }
});

test("comutatorul de test nu merge cu cheie LIVE sau în producție", () => {
  const plan = { code: "pro", isActive: false };
  const env = { SUBSCRIPTIONS_TEST_PURCHASE: "true", STRIPE_SECRET_KEY: "sk_test_x", NODE_ENV: "development" };
  assert.equal(services.canPurchase(plan, env), true);
  assert.equal(services.canPurchase(plan, { ...env, STRIPE_SECRET_KEY: "sk_live_x" }), false);
  assert.equal(services.canPurchase(plan, { ...env, NODE_ENV: "production" }), false);
  assert.equal(services.canPurchase({ code: "premium", isActive: true }, { ...env, SUBSCRIPTION_MAINTENANCE_ENABLED: "true" }), false);
});

test("un singur abonament: cereri paralele, checkout vechi închis, al doilea abonament refuzat", async () => {
  const openSessions = () => [...S.sessions.values()].filter((s) => s.status === "open");
  const both = await Promise.all([1, 2].map(() => call("POST", "/billing/checkout", { plan: "pro" })));
  assert.ok(both.some((r) => r.status === 200) && both.every((r) => [200, 409].includes(r.status)));
  assert.equal(openSessions().length, 1);
  await ok("POST", "/billing/checkout", { plan: "business" });
  assert.deepEqual(openSessions().map((s) => s.line_items[0].price), ["business_month"]);

  payCheckout(); // plătit, webhook-ul încă nu a ajuns
  assert.equal(await errorOf("POST", "/billing/checkout", { plan: "pro" }), "already_subscribed");
  assert.deepEqual(await terms(), BUSINESS);
  assert.equal(S.subs.size, 1);
});

/* ---------- webhook ---------- */

test("evenimente duplicate și în altă ordine: aceeași stare, fără rânduri sau facturi în plus", async () => {
  const sub = await subscribe();
  const oldView = viewSub(sub);
  const firstInvoice = structuredClone(latestInvoice());
  const rows = tables.vendorSubscription.length;

  assert.equal((await webhook("invoice.paid", firstInvoice, { id: "evt_same" })).body.duplicate, undefined);
  assert.equal((await webhook("invoice.paid", firstInvoice, { id: "evt_same" })).body.duplicate, true);

  await ok("POST", "/billing/subscription/cancel");
  await webhook("customer.subscription.updated", oldView); // „activ”, dinaintea anulării
  assert.equal(row().status, "canceled_at_period_end");

  renew();
  await webhook("customer.subscription.deleted", viewSub(sub));
  await webhook("customer.subscription.updated", oldView);
  await webhook("invoice.payment_succeeded", firstInvoice);
  assert.equal(row().status, "canceled");
  assert.deepEqual(await terms(), BASIC);

  assert.equal(tables.vendorSubscription.length, rows);
  assert.equal(tables.invoice.length, 0); // plata Stripe nu creează o factură Artfest
});

test("factura plătită ajunge înaintea checkout.session.completed, în formatul nou Stripe", async () => {
  await ok("POST", "/billing/checkout", { plan: "pro" });
  const { session } = payCheckout();
  const { subscription, ...invoice } = latestInvoice();
  await webhook("invoice.paid", { ...invoice, parent: { subscription_details: { subscription } } });
  assert.deepEqual(await terms(), PRO);
  await webhook("checkout.session.completed", session);
  assert.equal(tables.vendorSubscription.filter((r) => r.stripeSubscriptionId).length, 1);
});

test("două sincronizări simultane: cea cu date vechi nu suprascrie starea nouă", async () => {
  const sub = await subscribe();
  let raced = false;
  S.onRetrieve = async () => {
    if (raced) return;
    raced = true;
    sub.cancel_at_period_end = true;
    await services.syncStripeSubscription(sub.id); // ajunge prima la scriere
  };
  await services.syncStripeSubscription(sub.id);
  assert.equal(row().status, "canceled_at_period_end");
});

test("abonament Stripe străin: ignorat; preț necunoscut: eroare, apoi reluat fără pierdere", async () => {
  const sub = await subscribe();
  S.subs.set("sub_other", { ...structuredClone(sub), id: "sub_other", metadata: {} });
  assert.equal((await webhook("customer.subscription.updated", { id: "sub_other" })).status, 200);
  assert.equal(tables.vendorSubscription.some((r) => r.stripeSubscriptionId === "sub_other"), false);

  const unknown = {
    ...structuredClone(sub),
    id: "sub_new",
    metadata: { kind: "vendor_subscription", vendorId: "vendor-2" },
    item: { id: "x", price: { id: "necunoscut", recurring: { interval: "month" } } },
  };
  S.subs.set("sub_new", unknown);
  const send = () => webhook("customer.subscription.created", { id: "sub_new" }, { id: "evt_retry" });
  assert.equal((await send()).status, 500);
  unknown.item.price = S.prices.get("pro_month");
  assert.equal((await send()).status, 200);
  assert.equal(row(unknown).vendorId, "vendor-2");
});

/* ---------- reînnoire și grație ---------- */

test("reînnoire reușită: fără întrerupere între finalul perioadei și webhook", async () => {
  const sub = await subscribe();
  renew();
  assert.deepEqual(await terms(), PRO);
  assert.equal((await overview()).state, "renewing");
  await webhook("invoice.paid", latestInvoice());
  assert.equal(row().endAt.getTime(), sub.periodEnd * 1000);
  assert.equal((await overview()).state, "active");
});

test("reînnoire eșuată: 3 zile fixe de grație, apoi Basic și oprire în Stripe, fără logarea vânzătorului", async () => {
  const sub = await subscribe("business");
  const paidEnd = sub.periodEnd;
  const graceEnd = date(paidEnd + 3 * DAY).toISOString();
  renew(sub, { works: false });
  const failed = () => webhook("invoice.payment_failed", latestInvoice());
  await failed();

  const view = await overview();
  assert.deepEqual([view.state, view.graceEndsAt], ["grace", graceEnd]);
  assert.ok(view.payUrl);
  assert.deepEqual(await terms(), BUSINESS);

  for (const days of [1, 2, 2.9]) {
    setClock(paidEnd + days * DAY);
    await failed();
    assert.equal((await overview()).graceEndsAt, graceEnd); // reîncercările nu o prelungesc
    assert.deepEqual(await terms(), BUSINESS);
  }
  assert.equal((await services.runSubscriptionMaintenance()).ended, 0);

  setClock(paidEnd + 3 * DAY);
  assert.deepEqual(await terms(), BASIC); // înainte de orice job sau webhook
  await failed();
  assert.deepEqual(await terms(), BASIC);

  assert.equal((await services.runSubscriptionMaintenance()).ended, 1);
  assert.equal(sub.status, "canceled");
  assert.equal(latestInvoice().status, "void");
  assert.equal(row().status, "expired");
  assert.equal(row().endAt.getTime(), paidEnd * 1000);
  assert.equal((await services.runSubscriptionMaintenance()).checked, 0);
  assert.equal((await overview()).actions.checkout, true);
});

test("plata recuperată în grație: abonamentul continuă normal", async () => {
  const sub = await subscribe();
  renew(sub, { works: false });
  await updated();
  setClock(clock + 2 * DAY);
  payOpenInvoice();
  await webhook("invoice.paid", latestInvoice());
  const view = await overview();
  assert.deepEqual([view.state, view.graceEndsAt], ["active", null]);
  assert.equal(row().endAt.getTime(), sub.periodEnd * 1000);
  assert.equal((await services.runSubscriptionMaintenance()).checked, 0);
});

test("Stripe renunță la plată înainte de 3 zile: grația rămâne, dar se poate cumpăra din nou", async () => {
  const sub = await subscribe();
  const paidEnd = sub.periodEnd;
  renew(sub, { works: false });
  Object.assign(sub, { status: "canceled", ended_at: clock, cancellation_details: { reason: "payment_failed" } });
  await webhook("customer.subscription.deleted", viewSub(sub));

  const view = await overview();
  assert.deepEqual(await terms(), PRO);
  assert.equal(view.payUrl, null);
  assert.equal(latestInvoice(sub).status, "void"); // plata ei nu ar mai reactiva nimic
  assert.deepEqual([view.actions.checkout, view.actions.cancel], [true, false]);

  const second = await subscribe("business");
  assert.deepEqual(await terms(), BUSINESS);
  setClock(paidEnd + 3 * DAY + 1);
  await services.runSubscriptionMaintenance();
  assert.equal(row(sub).status, "expired");
  assert.equal(second.status, "active");
  assert.deepEqual(await terms(), BUSINESS);
});

test("webhook-uri pierdute: jobul recuperează checkout-ul și reînnoirea", async () => {
  await ok("POST", "/billing/checkout", { plan: "pro" });
  const { sub } = payCheckout();
  setClock(T0 + 3600);
  await services.runSubscriptionMaintenance();
  assert.deepEqual(await terms(), PRO);
  renew();
  await services.runSubscriptionMaintenance();
  assert.equal(row().endAt.getTime(), sub.periodEnd * 1000);
});

/* ---------- upgrade / downgrade ---------- */

test("Pro -> Business lunar: se plătește diferența, perioada rămâne, istoricul planului se păstrează", async () => {
  const sub = await subscribe();
  const end = sub.periodEnd;
  setClock(T0 + 10 * DAY);
  const { preview, result } = await change("business", "month");
  assert.deepEqual([preview.mode, result], ["now", "changed"]);
  assert.ok(preview.amountDueCents > 0 && preview.amountDueCents < 15000);
  assert.equal(latestInvoice().amount_paid, preview.amountDueCents);
  assert.deepEqual(await terms(), BUSINESS);
  assert.equal(row().endAt.getTime(), end * 1000);
  assert.deepEqual(row().meta.planHistory.map((h) => h.planCode), ["pro"]);
});

test("upgrade neplătit: rămâne Pro până la plata diferenței; suma expirată e refuzată", async () => {
  await subscribe();
  S.cardWorks = false;
  const { result, payUrl, subscription } = await change("business", "month");
  assert.equal(result, "requires_payment");
  assert.ok(payUrl);
  assert.deepEqual([subscription.pendingChange.planCode, subscription.state], ["business", "active"]);
  assert.deepEqual(await terms(), PRO);
  assert.equal(await errorOf("POST", CHANGE, { plan: "business", period: "month", prorationDate: clock }), "change_pending_payment");

  payOpenInvoice();
  await updated();
  assert.deepEqual(await terms(), BUSINESS);

  for (const prorationDate of [undefined, clock - 3600, clock + 3600]) {
    assert.equal(await errorOf("POST", CHANGE, { plan: "business", period: "year", prorationDate }), "preview_expired");
  }
  assert.equal(await errorOf("POST", CHANGE, { plan: "business", period: "month", prorationDate: clock }), "same_plan");
});

test("perioada de plată: lunar -> anual imediat; anual -> lunar la finalul anului plătit", async () => {
  const sub = await subscribe("pro", "month");
  setClock(T0 + 10 * DAY);
  assert.equal((await change("business", "year")).result, "changed");
  assert.equal(row().endAt.getTime(), addPeriod(T0 + 10 * DAY, "year") * 1000);

  const yearEnd = sub.periodEnd;
  const { preview } = await change("business", "month");
  assert.deepEqual([preview.mode, preview.amountDueCents], ["period_end", 0]);
  assert.equal(row().endAt.getTime(), yearEnd * 1000);
  renew();
  await updated();
  assert.equal(row().meta.period, "month");

  const mode = (currentPriceCents, currentPeriod, targetPriceCents, targetPeriod) =>
    services.changeMode({ currentPriceCents, currentPeriod, targetPriceCents, targetPeriod });
  assert.equal(mode(14900, "year", 29900, "month"), "period_end");
  assert.equal(mode(29900, "month", 14900, "year"), "period_end");
  assert.equal(mode(14900, "month", 14900, "year"), "now");
});

test("Business -> Pro: la finalul perioadei plătite; programarea se poate anula", async () => {
  const sub = await subscribe("business");
  const { result, subscription } = await change("pro", "month");
  assert.equal(result, "scheduled");
  assert.equal(subscription.plan.code, "business");
  assert.deepEqual([subscription.scheduledChange.planCode, subscription.nextPaymentCents], ["pro", 14900]);
  assert.equal(subscription.scheduledChange.effectiveAt, date(sub.periodEnd).toISOString());
  assert.deepEqual(await terms(), BUSINESS);

  const kept = (await ok("POST", "/billing/subscription/change/cancel")).subscription;
  assert.deepEqual([kept.scheduledChange, kept.nextPaymentCents], [null, 29900]);

  await change("pro", "month");
  renew();
  await updated();
  assert.deepEqual(await terms(), PRO);
  assert.equal(latestInvoice().amount_paid, 14900);
});

/* ---------- anulare ---------- */

test("anulare: Stripe nu mai încasează, beneficii până la final, reactivare, apoi Basic", async () => {
  const sub = await subscribe();
  const end = sub.periodEnd;
  const { subscription } = await ok("POST", "/vendors/me/subscription/cancel"); // adresa veche
  assert.equal(sub.cancel_at_period_end, true);
  assert.deepEqual(
    [subscription.state, subscription.nextPaymentAt, subscription.paidThrough],
    ["canceling", null, date(end).toISOString()]
  );
  assert.deepEqual(await terms(), PRO);
  assert.equal(await errorOf("POST", CHANGE, { plan: "business", period: "month", prorationDate: clock }), "reactivate_first");

  assert.equal((await ok("POST", "/billing/subscription/reactivate")).subscription.state, "active");
  assert.equal(sub.cancel_at_period_end, false);
  assert.equal(await errorOf("POST", "/billing/subscription/reactivate"), "not_canceled");

  await ok("POST", "/billing/subscription/cancel");
  const invoices = S.invoices.size;
  setClock(end);
  assert.deepEqual(await terms(), BASIC); // anularea voluntară nu are grație
  renew();
  await webhook("customer.subscription.deleted", viewSub(sub));
  assert.equal(S.invoices.size, invoices);
  assert.equal(row().status, "canceled");
  assert.equal((await overview()).plan.code, "basic");
  assert.equal(tables.vendor[0].isActive, true);
});

test("anulare cu schimbare programată, cu upgrade neplătit și în grație", async () => {
  const finish = async () => {
    renew();
    await updated();
    assert.deepEqual(await terms(), BASIC);
  };
  let sub = await subscribe("business");
  await change("pro", "month");
  await ok("POST", "/billing/subscription/cancel");
  assert.equal(sub.schedule, null);
  assert.equal((await overview()).scheduledChange, null);
  await finish();

  sub = await subscribe("pro");
  S.cardWorks = false;
  await change("business", "month");
  await ok("POST", "/billing/subscription/cancel");
  assert.equal(latestInvoice().status, "void");
  assert.equal(sub.pending_update, null);
  await finish();

  sub = await subscribe("pro");
  renew(sub, { works: false });
  await updated();
  assert.deepEqual(await terms(), PRO);
  await ok("POST", "/billing/subscription/cancel");
  assert.equal(sub.status, "canceled");
  assert.equal(latestInvoice().status, "void");
  assert.deepEqual(await terms(), BASIC);
});

test("logarea vânzătorului nu închide local un abonament care încă se încasează în Stripe", async () => {
  tables.vendorSubscription = [];
  const sub = await subscribe();
  renew(sub, { works: false });
  await updated();
  setClock(sub.periodStart + 5 * DAY);
  await ok("GET", "/vendors/me/subscription/status");
  assert.equal(row().status, "past_due");
  assert.equal(tables.vendorSubscription.at(-1).planId, "plan-basic");
  await services.runSubscriptionMaintenance();
  assert.equal(sub.status, "canceled");
});

test("cont șters: abonamentul se oprește imediat, iar jobul reia o oprire eșuată", async () => {
  const first = await subscribe();
  await services.endAllVendorSubscriptions({ vendorId: VENDOR });
  assert.equal(first.status, "canceled");
  const second = await subscribe();
  tables.vendor[0].anonymizedAt = date(clock);
  await services.runSubscriptionMaintenance();
  assert.equal(second.status, "canceled");
});

/* ---------- planuri istorice, plăți ---------- */

test("planuri publice: Basic / Pro / Business; istoricul Premium rămâne vizibil la vânzătorul lui", async () => {
  delete process.env.SUBSCRIPTIONS_TEST_PURCHASE;
  const { items } = await (await fetch(`${base}/api/billing/plans`)).json();
  assert.deepEqual(items.map((p) => [p.code, p.purchasable]), [["basic", false], ["pro", false], ["business", false]]);

  const start = date(T0 - DAY);
  tables.vendorSubscription.push({
    id: "old",
    vendorId: VENDOR,
    planId: "plan-premium",
    status: "active",
    startAt: start,
    createdAt: start,
    updatedAt: start,
    endAt: date(T0 + DAY),
    meta: null,
  });
  const view = await overview();
  assert.deepEqual([view.plan.code, view.priceCents], ["premium", 14900]);
  // byChannel: null = politica actuală, nu cea pe canal (frontendul o tratează ca falsă: commissionTexts.js)
  assert.deepEqual(view.commissions, { artfestOrdersBps: 500, ownOrdersBps: 500, flat: false, byChannel: null, policyVersion: "2026-12" });
  assert.deepEqual([view.actions.cancel, view.nextPaymentAt], [false, null]); // fără Stripe nu se reînnoiește
});

test("plăți și card: doar ale vânzătorului; cardul din Checkout devine cardul implicit", async () => {
  const sub = await subscribe();
  assert.equal(sub.default_payment_method, null);
  assert.deepEqual(S.calls[0], ["customer.update", { invoice_settings: { default_payment_method: "pm_1" } }]);

  const fiscal = { type: "SUBSCRIPTION", direction: "PLATFORM_TO_VENDOR", provider: "SMARTBILL", issueDate: date(T0), totalGross: "99" };
  tables.invoice.push({ ...fiscal, id: "f1", vendorId: VENDOR }, { ...fiscal, id: "f2", vendorId: "vendor-2" });
  const list = await ok("GET", "/billing/subscription/payments");
  assert.deepEqual(list.payments.map((p) => [p.amountCents, p.status]), [[14900, "paid"]]);
  assert.deepEqual(list.fiscalInvoices.map((f) => f.id), ["f1"]);
  assert.equal(list.card.last4, "4242");
  assert.deepEqual((await ok("GET", "/billing/subscription/payments", null, "user-2")).payments, []);
});

/* ---------- oferta de lansare ---------- */

const VENDORS = ["vendor-1", "vendor-2", "vendor-3"];
const userOf = (vendorId) => vendorId.replace("vendor", "user");
const claimOf = (vendorId = VENDOR) => tables.subscriptionOfferClaim.find((c) => c.vendorId === vendorId);
const claims = () => Object.fromEntries(tables.subscriptionOfferClaim.map((c) => [c.vendorId, c.status]));
const lastSession = () => [...S.sessions.values()].at(-1);
const buyPro = (vendorId = VENDOR, body = {}) => call("POST", "/billing/checkout", { plan: "pro", period: "month", ...body }, userOf(vendorId));

function openOffer(maxClaims = 20, extra = {}) {
  S.coupons.set(LAUNCH_OFFER.stripeCouponId, {
    id: LAUNCH_OFFER.stripeCouponId,
    valid: true,
    amount_off: 5000,
    currency: "ron",
    duration: "repeating",
    duration_in_months: 12,
    applies_to: { products: ["prod_pro"] },
  });
  tables.subscriptionOffer = [{ code: LAUNCH_OFFER.code, enabled: true, maxClaims, endsAt: null, ...extra }];
}

test("oferta: 99 lei în 12 plăți lunare, apoi 149; toate beneficiile Pro", async () => {
  openOffer();
  const offer = { planCode: "pro", period: "month", priceCents: 9900, months: 12, maxClaims: 20 };
  assert.deepEqual((await overview()).availableOffer, offer);

  const sub = await subscribe();
  assert.equal(claimOf().status, "USED");
  let view = await overview();
  assert.deepEqual([view.priceCents, view.nextPaymentCents, view.activeOffer.regularPriceCents], [9900, 9900, 14900]);
  assert.equal(view.availableOffer, null);
  assert.deepEqual(await terms(), PRO);

  const paid = [latestInvoice().amount_paid];
  for (let i = 1; i < 14; i += 1) {
    if (i === 12) assert.equal((await overview()).nextPaymentCents, 14900); // anunțat înainte de plata a 13-a
    renew(sub);
    await updated();
    paid.push(latestInvoice().amount_paid);
  }
  assert.deepEqual(paid, [...Array(12).fill(9900), 14900, 14900]);
  view = await overview();
  assert.deepEqual([view.priceCents, view.activeOffer], [14900, null]);
});

test("oferta: doar Pro lunar, doar pornită, în termen și cu cuponul corect", async () => {
  openOffer();
  for (const [plan, period] of [["pro", "year"], ["business", "month"]]) {
    await ok("POST", "/billing/checkout", { plan, period });
    assert.equal(lastSession().discounts, undefined);
  }
  assert.equal(tables.subscriptionOfferClaim.length, 0);

  for (const extra of [{ enabled: false }, { endsAt: date(T0 - 1) }]) {
    openOffer(20, extra);
    assert.equal((await overview()).availableOffer, null);
    assert.equal((await buyPro()).status, 200);
    assert.equal(lastSession().discounts, undefined);
    lastSession().status = "expired";
  }

  openOffer();
  S.coupons.get(LAUNCH_OFFER.stripeCouponId).amount_off = 9000;
  assert.equal((await buyPro()).body.error, "plan_not_configured");
  assert.equal(tables.subscriptionOfferClaim.length, 0);
});

test("ultimul loc, cereri simultane: un singur câștigător; ceilalți nu plătesc mai mult decât au văzut", async () => {
  openOffer(1);
  const results = await Promise.all(VENDORS.map((v) => buyPro(v, { expectedPriceCents: 9900 })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
  assert.ok(results.filter((r) => r.status === 409).every((r) => r.body.error === "price_changed"));
  assert.equal(S.sessions.size, 1);
  assert.deepEqual(Object.values(claims()), ["RESERVED"]);

  const loser = VENDORS[results.findIndex((r) => r.status === 409)];
  assert.equal((await ok("GET", "/billing/subscription", null, userOf(loser))).subscription.availableOffer, null);
  assert.equal((await buyPro(loser, { expectedPriceCents: 14900 })).status, 200);
  assert.equal(lastSession().discounts, undefined);
});

test("rezervarea: ținută până la confirmarea Stripe, eliberată la expirare, mutată la reluarea plății", async () => {
  openOffer(1);
  await buyPro();
  const first = lastSession();
  setClock(T0 + 120);
  await buyPro(); // același vânzător redeschide plata: același loc
  assert.equal(first.status, "expired");
  assert.deepEqual(claims(), { "vendor-1": "RESERVED" });

  // termenul a trecut, dar plata s-a făcut chiar atunci, iar webhook-ul nu a ajuns
  payCheckout();
  setClock(T0 + 3600);
  assert.equal((await buyPro("vendor-2", { expectedPriceCents: 9900 })).body.error, "price_changed");
  assert.deepEqual(claims(), { "vendor-1": "USED" });

  openOffer(2);
  await buyPro("vendor-2");
  const abandoned = lastSession();
  abandoned.status = "expired";
  setClock(T0 + 7200); // checkout.session.expired pierdut: locul se verifică la Stripe când e nevoie
  assert.equal((await buyPro("vendor-3", { expectedPriceCents: 9900 })).status, 200);
  assert.deepEqual(claims(), { "vendor-1": "USED", "vendor-2": "RELEASED", "vendor-3": "RESERVED" });

  lastSession().status = "expired";
  await webhook("checkout.session.expired", lastSession());
  assert.equal(claims()["vendor-3"], "RELEASED");
});

test("prima plată eșuată ține locul cât se poate relua, apoi îl eliberează", async () => {
  openOffer();
  await buyPro();
  const { sub } = payCheckout({ works: false });
  await webhook("invoice.payment_failed", latestInvoice());
  assert.equal(claimOf().status, "RESERVED");
  sub.status = "incomplete_expired";
  await webhook("customer.subscription.deleted", viewSub(sub));
  assert.equal(claimOf().status, "RELEASED");
  assert.ok((await overview()).availableOffer); // nu a beneficiat încă
});

test("un singur beneficiu: anularea, recumpărarea sau alt cont cu același CUI nu redau oferta", async () => {
  openOffer();
  tables.vendorBilling = [
    { ...billingOf(VENDOR), cui: "RO 123" },
    { ...billingOf("vendor-2"), cui: "123" },
  ];
  const sub = await subscribe();
  const { endsAt } = (await overview()).activeOffer;

  await ok("POST", "/billing/subscription/cancel");
  await ok("POST", "/billing/subscription/reactivate");
  assert.equal((await overview()).activeOffer.endsAt, endsAt); // termenul nu pornește din nou

  await ok("POST", "/billing/subscription/cancel");
  renew(sub);
  await updated();
  assert.deepEqual(await terms(), BASIC);
  assert.equal(claimOf().status, "USED");
  for (const vendor of [VENDOR, "vendor-2"]) {
    assert.equal((await buyPro(vendor, { expectedPriceCents: 9900 })).body.error, "price_changed");
  }
});

test("oferta la schimbarea planului: nu ajunge la Business sau anual; înapoi pe Pro doar restul celor 12 luni", async () => {
  openOffer();
  const sub = await subscribe();
  const { endsAt } = (await overview()).activeOffer;
  assert.equal((await change("business", "month")).preview.priceCents, 29900);
  let view = await overview();
  assert.deepEqual([view.priceCents, view.nextPaymentCents, view.activeOffer], [29900, 29900, null]);

  const back = await change("pro", "month");
  assert.deepEqual([back.preview.mode, back.preview.priceCents, back.subscription.nextPaymentCents], ["period_end", 9900, 9900]);
  assert.equal(back.subscription.scheduledChange.priceCents, 9900); // anunțul = suma care se va plăti
  renew(sub);
  await updated();
  assert.equal(latestInvoice().amount_paid, 9900);
  view = await overview();
  assert.deepEqual([view.priceCents, view.activeOffer.endsAt], [9900, endsAt]);

  assert.equal((await change("pro", "year")).preview.priceCents, 149000);
  assert.deepEqual([(await overview()).nextPaymentCents, (await overview()).activeOffer], [149000, null]);
});

test("fără migrație: oferta nu există, iar cumpărarea merge la prețul întreg", async () => {
  openOffer();
  const missing = async () => {
    throw Object.assign(new Error("tabel"), { code: "P2021" });
  };
  const original = db.subscriptionOffer;
  const originalClaims = db.subscriptionOfferClaim;
  db.subscriptionOffer = { findUnique: missing };
  db.subscriptionOfferClaim = { updateMany: missing };
  try {
    await buyPro();
    lastSession().status = "expired";
    assert.equal((await webhook("checkout.session.expired", lastSession())).status, 200);
    await subscribe();
    assert.equal((await overview()).nextPaymentCents, 14900);
    db.subscriptionOffer = undefined;
    assert.equal((await overview()).availableOffer, null);
  } finally {
    db.subscriptionOffer = original;
    db.subscriptionOfferClaim = originalClaims;
  }
});

test("Admin: pornește oferta, cel mult 20 de locuri, doar rolul ADMIN", async () => {
  const save = (body, user = "admin") => call("PUT", "/admin/subscription-offer", body, user);
  assert.equal((await save({ enabled: true, maxClaims: 20 }, "user-1")).status, 403);
  assert.equal((await save({ enabled: true, maxClaims: 21 })).status, 400);
  openOffer();
  tables.subscriptionOffer = [];
  const saved = (await save({ enabled: true, maxClaims: 5, endsAt: null })).body;
  assert.deepEqual([saved.settings.enabled, saved.settings.endsAt, saved.counts], [true, null, { used: 0, reserved: 0, free: 5 }]);
  await subscribe();
  const view = await ok("GET", "/admin/subscription-offer", null, "admin");
  assert.deepEqual([view.counts.used, view.claims[0].vendorName], [1, "Atelier"]);
});

/* ---------- oferta de lansare: locurile 20 / 21, dublu click, Admin, facturi, politica de comision ---------- */

// furnizori în plus pentru scenariile cu 20+ locuri (vendor-4 … vendor-N, user-4 … user-N)
function addVendors(count) {
  for (let i = tables.vendor.length + 1; i <= count; i += 1) {
    tables.vendor.push({ id: `vendor-${i}`, userId: `user-${i}`, displayName: `Atelier ${i}`, email: `v${i}@t.test`, isActive: true, anonymizedAt: null });
  }
}
// un loc confirmat de alt furnizor (ca după o plată reală)
const usedClaim = (vendorId) => ({ offerCode: LAUNCH_OFFER.code, vendorId, status: "USED", reservedAt: date(T0 - DAY), usedAt: date(T0 - DAY), releasedAt: null });
const publicOffer = async () => (await ok("GET", "/billing/plans")).launchOffer;

test("al 20-lea furnizor primește oferta; al 21-lea plătește 149 lei, iar oferta nu mai apare public", async () => {
  openOffer(20);
  addVendors(21);
  tables.subscriptionOfferClaim = Array.from({ length: 18 }, (_, i) => usedClaim(`vendor-${i + 4}`)); // 18 locuri confirmate
  assert.deepEqual(await publicOffer(), { planCode: "pro", period: "month", priceCents: 9900, months: 12, maxClaims: 20 });

  // al 19-lea și al 20-lea: cu ofertă, prima plată 99 lei
  for (const vendorId of ["vendor-1", "vendor-2"]) {
    const offer = (await ok("GET", "/billing/subscription", null, userOf(vendorId))).subscription.availableOffer;
    assert.deepEqual(offer, { planCode: "pro", period: "month", priceCents: 9900, months: 12, maxClaims: 20 });
    assert.equal((await buyPro(vendorId, { expectedPriceCents: 9900 })).status, 200);
    assert.deepEqual(lastSession().discounts, [{ coupon: LAUNCH_OFFER.stripeCouponId }]);
    const { session } = payCheckout();
    await webhook("checkout.session.completed", session);
    assert.equal(latestInvoice().amount_paid, 9900);
    assert.equal(claimOf(vendorId).status, "USED");
  }
  assert.equal(tables.subscriptionOfferClaim.filter((c) => c.status === "USED").length, 20);

  // al 21-lea: fără ofertă pe card / public; plata cu 99 lei e refuzată, cea cu 149 lei merge fără reducere
  assert.equal(await publicOffer(), null);
  assert.equal((await ok("GET", "/billing/subscription", null, "user-3")).subscription.availableOffer, null);
  assert.equal((await buyPro("vendor-3", { expectedPriceCents: 9900 })).body.error, "price_changed");
  assert.equal((await buyPro("vendor-3", { expectedPriceCents: 14900 })).status, 200);
  assert.equal(lastSession().discounts, undefined);
  payCheckout();
  await webhook("checkout.session.completed", lastSession());
  assert.equal(latestInvoice().amount_paid, 14900);
  assert.equal(claimOf("vendor-3"), undefined);
});

test("dublu click pe „Activează Pro”: o singură sesiune Stripe, un singur loc rezervat", async () => {
  openOffer(20);
  // interfața blochează butonul după primul click; serverul se apără și singur: cererile trec pe rând
  // (lock pe furnizor), a doua fie e refuzată (checkout_in_progress), fie închide sesiunea primei
  const results = await Promise.all([buyPro(VENDOR, { expectedPriceCents: 9900 }), buyPro(VENDOR, { expectedPriceCents: 9900 })]);
  assert.ok(results.some((r) => r.status === 200));
  assert.ok(results.every((r) => r.status === 200 || r.body.error === "checkout_in_progress"));
  const open = [...S.sessions.values()].filter((x) => x.status === "open");
  assert.equal(open.length, 1); // o singură plată posibilă
  assert.deepEqual(open[0].discounts, [{ coupon: LAUNCH_OFFER.stripeCouponId }]);
  assert.deepEqual(claims(), { [VENDOR]: "RESERVED" }); // un singur loc
  assert.equal(claimOf().vendorSubscriptionId, open[0].metadata.pendingVendorSubscriptionId);
  payCheckout();
  await webhook("checkout.session.completed", lastSession());
  assert.equal(tables.vendorSubscription.filter((r) => r.stripeSubscriptionId).length, 1);
  assert.equal(claimOf().status, "USED");
});

test("Admin micșorează locurile după start: beneficiarii confirmați își păstrează oferta, cei noi nu o mai primesc", async () => {
  openOffer(20);
  const sub1 = await subscribe(); // vendor-1
  assert.equal((await buyPro("vendor-2")).status, 200);
  payCheckout();
  await webhook("checkout.session.completed", lastSession());
  const save = (body) => call("PUT", "/admin/subscription-offer", body, "admin");
  assert.equal((await save({ enabled: true, maxClaims: 1, endsAt: null })).status, 200);

  // beneficiarii: reînnoirile continuă la 99 lei, termenul ofertei neschimbat
  const { endsAt } = (await overview()).activeOffer;
  renew(sub1);
  await updated(sub1);
  assert.equal(latestInvoice().amount_paid, 9900);
  assert.equal((await overview()).activeOffer.endsAt, endsAt);
  // furnizor nou: nimic
  assert.equal((await ok("GET", "/billing/subscription", null, "user-3")).subscription.availableOffer, null);
  assert.equal(await publicOffer(), null);
  assert.equal((await buyPro("vendor-3", { expectedPriceCents: 9900 })).body.error, "price_changed");

  // evidența Admin: total, confirmate, rezervate, disponibile + perioada și prețurile fiecărui beneficiar
  const view = await ok("GET", "/admin/subscription-offer", null, "admin");
  assert.deepEqual([view.settings.maxClaims, view.counts], [1, { used: 2, reserved: 0, free: 0 }]);
  const first = view.claims.find((c) => c.vendorId === VENDOR);
  assert.equal(first.offerEndsAt, endsAt);
  assert.ok(first.offerStartsAt);
  assert.deepEqual(
    [first.subscription.planCode, first.subscription.period, first.subscription.currentPriceCents, first.subscription.priceAfterOfferCents],
    ["pro", "month", 9900, 14900]
  );
  // Admin nu poate trece peste cele 20 de locuri din condițiile ofertei
  assert.equal((await save({ enabled: true, maxClaims: 21, endsAt: null })).status, 400);
});

test("factura abonamentului = suma încasată: 12 × 99 lei, apoi 149 lei; fără dubluri", async () => {
  startInvoicing("simulate");
  openOffer(20);
  const sub = await subscribe();
  for (let i = 1; i < 13; i += 1) {
    renew(sub);
    await updated();
    await webhook("invoice.paid", latestInvoice()); // webhook repetat: aceeași cerere
  }
  await services.processInvoiceRequests({ db });
  assert.deepEqual(
    requests().map((r) => r.amountCents),
    [...Array(12).fill(9900), 14900]
  );
  assert.deepEqual(
    tables.invoice.map((i) => [i.series, i.totalGross]),
    [...Array(12).fill(["SIMULARE", 99]), ["SIMULARE", 149]]
  );
  assert.equal(new Set(tables.invoice.map((i) => i.externalId)).size, 13);
});

test("oferta sub politica de comision unică: Pro cu 99 lei are 0% comision, ca orice Pro", async () => {
  const basic = tables.subscriptionPlan.find((p) => p.code === "basic");
  basic.meta = { ...basic.meta, commissionPolicy: { version: FLAT_COMMISSION_POLICY_VERSION, effectiveFrom: date(T0 - DAY).toISOString() } };
  assert.deepEqual(await terms(), ["basic", 500, 500]);
  openOffer(20);
  await subscribe();
  assert.equal((await overview()).priceCents, 9900);
  assert.deepEqual(await terms(), ["pro", 0, 0]);
  const { commissions } = await overview();
  assert.deepEqual([commissions.flat, commissions.artfestOrdersBps, commissions.ownOrdersBps], [true, 0, 0]);
});

/* ---------- facturi fiscale ---------- */

const LIVE = {
  mode: "live",
  fiscal: { series: "TST", taxName: "TestTax", taxPercentage: 21, paymentType: "Card online" },
  upgradesConfirmed: false,
};
const requests = () => tables.subscriptionInvoiceRequest;
const admin = (method, path, body) => call(method, `/admin/subscription-invoices${path}`, body, "admin");

function startInvoicing(mode = "simulate") {
  process.env.SUBSCRIPTION_INVOICING_MODE = mode;
  tables.vendorBilling = VENDORS.map(billingOf);
}
// o plată reală (livemode) cu emiterea „live” simulată
async function livePayment() {
  startInvoicing("record");
  await subscribe();
  requests()[0].livemode = true;
}
const runQueue = (issue, settings = LIVE) => services.processInvoiceRequests({ db, settings, issue });

test("Date facturare (Setări) = sursa unică: județul și localitatea se cer doar la o achiziție nouă", async () => {
  const billing = () => tables.vendorBilling.find((b) => b.vendorId === VENDOR);
  assert.deepEqual((await overview()).billingDetailsMissing, []);

  // furnizor existent fără județ / localitate: plata nouă e refuzată, cu câmpurile lipsă
  Object.assign(billing(), { county: null, city: null });
  assert.deepEqual((await overview()).billingDetailsMissing, ["county", "city"]);
  const refused = await buyPro();
  assert.deepEqual([refused.status, refused.body.error, refused.body.missing], [409, "billing_details_incomplete", ["county", "city"]]);
  assert.equal(tables.vendorSubscription.filter((s) => s.vendorId === VENDOR && s.status !== "active").length, 0); // nicio plată pornită
  assert.deepEqual((await ok("GET", "/billing/subscription/billing-details")).missing, ["county", "city"]);

  // valorile din tabela veche nu se mai folosesc (copiate o singură dată de migrație)
  tables.vendorBillingLocality = [{ vendorId: VENDOR, county: "Cluj", city: "Cluj-Napoca", country: "Romania" }];
  assert.deepEqual((await overview()).billingDetailsMissing, ["county", "city"]);

  // furnizor nou, fără date de facturare deloc
  tables.vendorBilling = tables.vendorBilling.filter((b) => b.vendorId !== VENDOR);
  assert.deepEqual((await buyPro()).body.missing, ["name", "address", "email", "county", "city"]);

  // completate în Setări -> plata pornește, cu datele noi
  tables.vendorBilling.push({ ...billingOf(VENDOR), county: "Cluj", city: "Cluj-Napoca" });
  assert.equal((await buyPro()).status, 200);
  const { details } = await ok("GET", "/billing/subscription/billing-details");
  assert.deepEqual([details.county, details.city], ["Cluj", "Cluj-Napoca"]);
});

test("abonament activ: datele de facturare incomplete nu blochează reînnoirea; factura așteaptă datele", async () => {
  startInvoicing();
  const sub = await subscribe();
  assert.deepEqual(await terms(), PRO);
  Object.assign(tables.vendorBilling.find((b) => b.vendorId === VENDOR), { county: null, city: null });
  assert.deepEqual((await overview()).billingDetailsMissing, []); // nu se cere nimic furnizorului cu abonament activ

  renew(sub);
  await updated();
  assert.deepEqual(await terms(), PRO);
  await services.processInvoiceRequests({ db });
  const cycle = requests().find((r) => r.kind === "subscription_cycle");
  assert.equal(cycle.status, "PENDING");
  assert.match(cycle.lastError, /county, city/);
});

test("o plată = o cerere = o factură, oricâte webhook-uri; reînnoirea are factura ei", async () => {
  startInvoicing();
  const sub = await subscribe();
  for (let i = 0; i < 3; i += 1) await webhook("invoice.paid", latestInvoice());
  assert.equal(requests().length, 1);
  assert.deepEqual(
    [requests()[0].stripeInvoiceId, requests()[0].amountCents, requests()[0].kind, requests()[0].vendorSubscriptionId],
    [latestInvoice().id, 14900, "subscription_create", row().id]
  );

  let list = await ok("GET", "/billing/subscription/payments");
  assert.equal(list.payments[0].fiscalInvoice, "processing");
  await Promise.all([1, 2].map(() => services.processInvoiceRequests({ db }))); // două instanțe
  assert.deepEqual([requests()[0].status, tables.invoice.length], ["ISSUED", 1]);
  const [invoice] = tables.invoice;
  assert.deepEqual(
    [invoice.type, invoice.status, invoice.provider, invoice.series, invoice.totalGross, invoice.externalId],
    ["SUBSCRIPTION", "PAID", "LOCAL", "SIMULARE", 149, latestInvoice().id]
  );
  list = await ok("GET", "/billing/subscription/payments");
  assert.deepEqual([list.payments[0].fiscalInvoice, list.fiscalInvoices.length], ["simulated", 1]);

  renew(sub);
  await updated();
  await services.processInvoiceRequests({ db });
  assert.deepEqual([requests().length, tables.invoice.length, requests()[1].kind], [2, 2, "subscription_cycle"]);
});

test("plată neconfirmată: nicio cerere; eroare la salvarea cererii: abonamentul e activ, jobul o reface", async () => {
  startInvoicing();
  await buyPro();
  payCheckout({ works: false });
  await webhook("invoice.payment_failed", latestInvoice());
  assert.equal(requests().length, 0);
  payOpenInvoice();

  const { createMany } = db.subscriptionInvoiceRequest;
  db.subscriptionInvoiceRequest.createMany = async () => {
    throw new Error("DB");
  };
  assert.equal((await webhook("invoice.paid", latestInvoice())).status, 200);
  db.subscriptionInvoiceRequest.createMany = createMany;
  assert.deepEqual([await terms(), requests().length], [PRO, 0]);
  await services.runSubscriptionMaintenance();
  assert.equal(requests().length, 1);
});

test("SmartBill real: datele trimise, totalul = suma încasată, TVA inclus", async () => {
  await livePayment();
  let sent;
  const result = await runQueue(async (payload) => ((sent = payload), { series: "TST", number: "7", documentId: "1" }));
  assert.deepEqual(result, { issued: 1 });
  assert.deepEqual(
    [sent.client.name, sent.client.vatCode, sent.client.county, sent.client.city, sent.sendEmail, sent.isDraft],
    ["Atelier SRL", "RO11", "Bucuresti", "Sector 2", false, false]
  );
  assert.deepEqual([sent.products[0].price, sent.products[0].isTaxIncluded, sent.payment.value], [149, true, 149]);
  const [invoice] = tables.invoice;
  assert.deepEqual([invoice.provider, invoice.totalNet, invoice.totalVat, invoice.totalGross], ["SMARTBILL", 123.14, 25.86, 149]);
});

test("răspuns pierdut sau proces oprit: verificare manuală, niciodată retrimis automat", async () => {
  await livePayment();
  let calls = 0;
  const lost = async () => {
    calls += 1;
    throw new services.SmartBillIssueError("unknown", "timeout");
  };
  assert.deepEqual(await runQueue(lost), { review: 1 });
  setClock(clock + 30 * DAY);
  await runQueue(lost);
  assert.deepEqual([calls, requests()[0].status], [1, "NEEDS_REVIEW"]);
  assert.equal(row().status, "active");

  const id = requests()[0].id;
  assert.equal((await admin("POST", `/${id}/retry`)).body.error, "confirmation_required");
  assert.equal((await admin("POST", `/${id}/retry`, { confirmedNotIssued: true })).status, 200);
  assert.equal(requests()[0].history.at(-1).adminId, "admin");

  Object.assign(requests()[0], { status: "ISSUING", startedAt: date(clock - 3600) });
  assert.deepEqual(await runQueue(lost), { review: 1 });
  assert.equal(calls, 1);
});

test("refuz clar: eșuată, fără reîncercare; netrimisă: reîncercată automat, cu pauză", async () => {
  await livePayment();
  const fail = (outcome) => async () => {
    throw new services.SmartBillIssueError(outcome, "motiv");
  };
  assert.deepEqual(await runQueue(fail("not_sent")), { retry: 1 });
  assert.deepEqual(await runQueue(fail("not_sent")), {}); // pauza nu a trecut
  setClock(clock + 16 * 60);
  assert.deepEqual(await runQueue(fail("rejected")), { failed: 1 });
  assert.deepEqual([requests()[0].status, requests()[0].lastError], ["FAILED", "motiv"]);
  assert.equal((await admin("POST", `/${requests()[0].id}/retry`)).status, 200);
  assert.deepEqual(await runQueue(async () => ({ series: "TST", number: "8" })), { issued: 1 });
  assert.equal((await admin("POST", `/${requests()[0].id}/retry`)).body.error, "request_not_retryable");
});

test("factură emisă, dar nesalvată la noi: verificare manuală, apoi legată după serie și număr", async () => {
  await livePayment();
  const { create } = db.invoice;
  db.invoice.create = async () => {
    throw new Error("DB");
  };
  assert.deepEqual(await runQueue(async () => ({ series: "TST", number: "9" })), { review: 1 });
  db.invoice.create = create;
  assert.match(requests()[0].lastError, /TST 9/);

  const link = (total, settings = LIVE) =>
    services.linkInvoiceRequest({ db, id: requests()[0].id, series: "TST", number: "9", issueDate: date(T0), settings, getTotal: async () => total });
  await assert.rejects(link(149, { mode: "record" }), { code: "link_needs_live" });
  await assert.rejects(link(null), { code: "invoice_not_found" });
  await assert.rejects(link(99), { code: "amount_mismatch" });
  await link(149);
  assert.deepEqual([requests()[0].status, tables.invoice.length, tables.invoice[0].providerNumber], ["ISSUED", 1, "9"]);
});

test("o plată TEST nu produce factură reală; upgrade-ul așteaptă confirmarea; același număr în altă serie", async () => {
  startInvoicing("record");
  await subscribe();
  const never = async () => assert.fail("nu trebuia trimisă");
  assert.deepEqual(await runQueue(never), {});

  await change("business", "month");
  const upgrade = requests().find((r) => r.kind === "subscription_update");
  assert.equal(upgrade.planName, "Business");
  upgrade.livemode = true;
  assert.deepEqual(await runQueue(never), { waiting: 1 });

  tables.invoice.push({ id: "comision", vendorId: VENDOR, type: "COMMISSION", series: "AF", number: "5" });
  const before = structuredClone(tables.invoice[0]);
  upgrade.nextAttemptAt = date(T0);
  assert.deepEqual(await runQueue(async () => ({ series: "TST", number: "5" }), { ...LIVE, upgradesConfirmed: true }), { issued: 1 });
  assert.deepEqual([tables.invoice[0], tables.invoice[1].number], [before, "TST-5"]);
});

test("configurarea facturării: oprită implicit; live incomplet sau simulare în producție = doar evidență", () => {
  const fiscal = {
    SUBSCRIPTION_INVOICE_SERIES: "S",
    SUBSCRIPTION_INVOICE_TAX_NAME: "T",
    SUBSCRIPTION_INVOICE_TAX_PERCENT: "0",
    SUBSCRIPTION_INVOICE_PAYMENT_TYPE: "Card",
  };
  const mode = (value, env = {}) => services.invoicingSettings({ SUBSCRIPTION_INVOICING_MODE: value, ...env });
  assert.equal(services.invoicingSettings({}).mode, "off");
  assert.equal(mode("orice").mode, "off");
  assert.equal(mode("simulate", { NODE_ENV: "production" }).mode, "record");
  assert.equal(mode("live", fiscal).mode, "live");
  for (const name of Object.keys(fiscal)) {
    const settings = mode("live", { ...fiscal, [name]: "" });
    assert.deepEqual([settings.mode, settings.missing], ["record", [name]]);
  }
  // planul activ comercial nu se vinde fără evidența facturilor
  const plan = { code: "pro", isActive: true };
  assert.equal(services.canPurchase(plan, { SUBSCRIPTION_MAINTENANCE_ENABLED: "true" }), false);
  assert.equal(services.canPurchase(plan, { SUBSCRIPTION_MAINTENANCE_ENABLED: "true", SUBSCRIPTION_INVOICING_MODE: "record" }), true);
});
