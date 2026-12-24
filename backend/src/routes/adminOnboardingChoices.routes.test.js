// src/routes/adminOnboardingChoices.routes.test.js
//
// Preferințele de la înregistrare în Admin, pe ruta REALĂ: interes vs. plan efectiv. Prisma in-memory, fără rețea.
// Rulare: node --experimental-test-module-mocks --test src/routes/adminOnboardingChoices.routes.test.js

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";

import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";

const DAY = 86400000;
const at = (days) => new Date(Date.now() + days * DAY);
const ROLES = { admin: "ADMIN", vendor: "VENDOR", client: "USER", influencer: "INFLUENCER" };

let data;
let table; // "ready" | "missing" | "no_client"

const visibleRows = (where) => {
  if (table === "missing") throw Object.assign(new Error("table does not exist"), { code: "P2021" });
  assert.deepEqual(where.vendor, { is: { anonymizedAt: null } });
  return data.choices.filter((c) => !data.vendors[c.vendorId].anonymizedAt && (!where.planCode || c.planCode === where.planCode));
};

const prisma = {
  get vendorOnboardingChoice() {
    if (table === "no_client") return undefined;
    return {
      findMany: async ({ where, take, skip }) =>
        visibleRows(where)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(skip, skip + take)
          .map((c) => ({ ...c, vendor: data.vendors[c.vendorId] })),
      groupBy: async ({ where }) =>
        Object.entries(Object.groupBy(visibleRows(where), (c) => c.planCode)).map(([planCode, rows]) => ({ planCode, _count: { _all: rows.length } })),
    };
  },
  user: { findUnique: async () => ({ tokenVersion: 0 }) },
  vendorSubscription: { findMany: async ({ where }) => data.subscriptions.filter((s) => where.vendorId.in.includes(s.vendorId)) },
  subscriptionPlan: { findUnique: async () => ({ id: "basic", code: "basic", name: "Basic", commissionBps: 1200 }) },
};

mock.module("../db.js", { namedExports: { prisma }, defaultExport: prisma });

let server;
let url;

before(async () => {
  const { default: routes } = await import("./adminOnboardingChoicesRoutes.js");
  const app = express();
  app.use(cookieParser(), routes);
  server = http.createServer(app).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  url = `http://127.0.0.1:${server.address().port}/onboarding-choices`;
});
after(() => server.close());

const PRO = { id: "pro", code: "pro", name: "Pro", commissionBps: 500 };
const sub = (vendorId, extra) => ({
  vendorId, status: "active", plan: PRO, stripeSubscriptionId: `sub_${vendorId}`, trialEndsAt: null,
  startAt: at(-40), createdAt: at(-40), updatedAt: at(-40), endAt: at(20), ...extra,
});

beforeEach(() => {
  table = "ready";
  const vendor = (displayName, extra) => ({ displayName, anonymizedAt: null, user: { email: `${displayName}@example.test`, firstName: "Ana", lastName: "Pop" }, ...extra });
  const choice = (vendorId, planCode, days) => ({ vendorId, planCode, businessDomain: "handmade_events", siteType: "online_store", updatedAt: at(-days) });
  data = {
    vendors: {
      interesat: vendor(""), platit: vendor("platit"), gratie: vendor("gratie"), proba: vendor("proba"), basic: vendor("basic"),
      vechi: vendor("vechi"), sters: vendor("sters", { anonymizedAt: at(-1) }),
    },
    choices: [choice("interesat", "pro", 1), choice("platit", "basic", 2), choice("gratie", "pro", 3), choice("proba", "business", 4), choice("basic", "basic", 5), choice("sters", "pro", 6)],
    subscriptions: [
      sub("platit"),
      sub("gratie", { status: "past_due", endAt: at(-1) }),
      sub("proba", { stripeSubscriptionId: null, trialEndsAt: at(20) }),
      sub("vechi"), // are Pro, dar nu a completat formularul
      sub("interesat", { status: "pending", stripeSubscriptionId: null }), // plată începută, neconfirmată
    ],
  };
});

async function get(query = "", role = "admin") {
  const token = jwt.sign({ sub: role, role: ROLES[role], tv: 0 }, process.env.JWT_SECRET);
  const res = await fetch(url + query, { headers: role === "nimeni" ? {} : { cookie: `token=${token}`, authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json() };
}

test("doar Admin", async () => {
  assert.equal((await get("", "nimeni")).status, 401);
  for (const role of ["vendor", "client", "influencer"]) assert.equal((await get("", role)).status, 403);
});

test("interesul și planul efectiv sunt separate; cine nu a completat formularul nu apare", async () => {
  const { body } = await get();
  assert.deepEqual(
    body.items.map((i) => [i.vendorId, i.interestPlanCode, i.activePlan.name, i.activePlan.billing]),
    [
      ["interesat", "pro", "Basic", "free"],
      ["platit", "basic", "Pro", "paid"],
      ["gratie", "pro", "Pro", "grace"],
      ["proba", "business", "Pro", "granted"],
      ["basic", "basic", "Basic", "free"],
    ]
  );
  assert.deepEqual(body.counts, { basic: 2, pro: 2, business: 1 });
  assert.equal(body.items[0].name, "Ana Pop"); // magazinul nu are încă nume
  assert.equal(body.items[0].expressedAt, data.choices[0].updatedAt.toISOString());
});

test("filtrul pe plan, paginarea și valorile invalide", async () => {
  const ids = async (query) => (await get(query)).body.items.map((i) => i.vendorId);
  assert.deepEqual(await ids("?plan=pro"), ["interesat", "gratie"]);
  assert.deepEqual(await ids("?plan=business"), ["proba"]);
  assert.deepEqual(await ids("?plan=basic&take=1&skip=1"), ["basic"]);
  assert.equal((await get("?plan=premium")).status, 400);
});

test("înainte de migrație răspunde că nu e pregătit, fără eroare", async () => {
  for (table of ["missing", "no_client"]) assert.deepEqual((await get()).body, { ready: false, counts: {}, items: [] });
});
