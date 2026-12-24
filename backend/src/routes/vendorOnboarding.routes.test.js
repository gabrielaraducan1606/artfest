// src/routes/vendorOnboarding.routes.test.js
//
// Alegerile de la înregistrarea furnizorului, pe ruta REALĂ. Prisma in-memory, fără rețea.
// Orice scriere în afara alegerii (abonament, ofertă, vânzător) ar eșua: modelele nu au metode de scriere.
// Rulare: node --experimental-test-module-mocks --test src/routes/vendorOnboarding.routes.test.js

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";

import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";

let data;
let table; // "ready" | "missing" | "no_client"

const missing = () => {
  if (table === "missing") throw Object.assign(new Error("table does not exist"), { code: "P2021" });
};

const vendorOnboardingChoice = {
  async findUnique({ where }) {
    missing();
    return data.choices.get(where.vendorId) || null;
  },
  async upsert({ where, create, update }) {
    missing();
    const row = { ...(data.choices.get(where.vendorId) || create), ...update, updatedAt: new Date() }; // @updatedAt
    data.choices.set(where.vendorId, row);
    return row;
  },
};

const prisma = {
  get vendorOnboardingChoice() {
    return table === "no_client" ? undefined : vendorOnboardingChoice;
  },
  user: { findUnique: async ({ where }) => data.users.find((u) => u.id === where.id) || null },
  vendor: {
    async findUnique({ where }) {
      const vendor = data.vendors.find((v) => v.userId === where.userId);
      return vendor ? { ...vendor, user: data.users.find((u) => u.id === vendor.userId) } : null;
    },
  },
  vendorBilling: { findUnique: async () => null },
  subscriptionOffer: {
    async findUnique() {
      if (data.offer instanceof Error) throw data.offer;
      return data.offer;
    },
  },
  subscriptionOfferClaim: { count: async () => data.claims, findUnique: async () => null, findFirst: async () => null },
};

mock.module("../db.js", { namedExports: { prisma }, defaultExport: prisma });

let server;
let url;

before(async () => {
  const { default: routes } = await import("./vendorOnboardingRoutes.js");
  const app = express();
  app.use(express.json(), cookieParser());
  app.use("/choice", routes);
  server = http.createServer(app).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  url = `http://127.0.0.1:${server.address().port}/choice`;
});
after(() => server.close());

beforeEach(() => {
  table = "ready";
  const user = (id, role, extra) => ({ id, role, status: "ACTIVE", locked: false, tokenVersion: 0, ...extra });
  data = {
    users: [
      user("nou", "VENDOR"),
      user("vechi", "VENDOR"),
      user("blocat", "VENDOR", { locked: true }),
      user("client", "USER"),
      user("influencer", "INFLUENCER"),
    ],
    vendors: [
      { id: "v-nou", userId: "nou", isActive: false }, // așa îl creează înregistrarea
      { id: "v-vechi", userId: "vechi", isActive: true },
      { id: "v-blocat", userId: "blocat", isActive: true },
    ],
    choices: new Map(),
    offer: null,
    claims: 0,
  };
});

const CHOICE = { businessDomain: "handmade_events", siteType: "online_store", planCode: "basic" };

async function call(method, userId, body) {
  const user = data.users.find((u) => u.id === userId);
  const token = user && jwt.sign({ sub: user.id, role: user.role, tv: 0 }, process.env.JWT_SECRET);
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json", ...(token ? { cookie: `token=${token}`, authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

test("doar furnizorul autentificat; cumpărătorul, influencerul și contul blocat sunt refuzați", async () => {
  assert.equal((await call("GET", null)).status, 401);
  for (const id of ["client", "influencer", "blocat"]) {
    assert.equal((await call("GET", id)).status, 403, id);
    assert.equal((await call("PUT", id, CHOICE)).status, 403, id);
  }
  assert.equal(data.choices.size, 0);
});

test("contul nou, încă nepublicat, își salvează și își recitește alegerea; fiecare o vede doar pe a lui", async () => {
  assert.deepEqual((await call("GET", "nou")).body, { choice: null, savedAt: null, availableOffer: null });
  assert.deepEqual((await call("PUT", "nou", CHOICE)).body, { ok: true, saved: true });
  assert.deepEqual((await call("PUT", "nou", { ...CHOICE, planCode: "pro" })).body, { ok: true, saved: true });
  const saved = (await call("GET", "nou")).body;
  assert.deepEqual(saved.choice, { ...CHOICE, planCode: "pro" });
  assert.ok(Date.now() - new Date(saved.savedAt) < 5000, "data ultimei confirmări");
  assert.equal((await call("GET", "vechi")).body.choice, null);
});

test("opțiunile „în curând” și valorile necunoscute sunt refuzate și prin apel direct", async () => {
  for (const patch of [{ businessDomain: "other" }, { siteType: "presentation" }]) {
    const res = await call("PUT", "nou", { ...CHOICE, ...patch });
    assert.equal(res.status, 409);
    assert.equal(res.body.error, "option_unavailable");
  }
  for (const body of [
    { ...CHOICE, businessDomain: "constructor" },
    { ...CHOICE, planCode: "premium" },
    { ...CHOICE, vendorId: "v-vechi" },
    { businessDomain: "handmade_events" },
  ]) {
    assert.equal((await call("PUT", "nou", body)).status, 400);
  }
  assert.equal(data.choices.size, 0);
});

test("oferta de lansare: doar cât e pornită și mai are locuri; o eroare nu blochează pagina", async () => {
  const offerOf = async () => (await call("GET", "nou")).body.availableOffer;

  data.offer = { enabled: true, endsAt: null, maxClaims: 20 };
  assert.deepEqual(await offerOf(), { planCode: "pro", period: "month", priceCents: 9900, months: 12, maxClaims: 20 });
  data.claims = 20;
  assert.equal(await offerOf(), null);
  data.claims = 0;
  data.offer = { enabled: false, endsAt: null, maxClaims: 20 };
  assert.equal(await offerOf(), null);
  data.offer = new Error("db");
  assert.equal((await call("GET", "nou")).status, 200);
});

test("înainte de migrație înregistrarea continuă, iar opțiunile dezactivate rămân refuzate", async () => {
  for (table of ["missing", "no_client"]) {
    assert.equal((await call("GET", "nou")).body.choice, null);
    assert.deepEqual((await call("PUT", "nou", CHOICE)).body, { ok: true, saved: false });
    assert.equal((await call("PUT", "nou", { ...CHOICE, businessDomain: "other" })).status, 409);
  }
});
