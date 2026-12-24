// Rutele Pro/Business (furnizor + Admin) pe autentificarea REALĂ: cine are acces și ce ajunge la servicii.
// Serviciile sunt simulate (logica lor e testată în services/planServices/*.test.js); fără DB și fără rețea.
// Rulare: node --experimental-test-module-mocks --test src/routes/planServices.routes.test.js

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5/x";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";

import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";

const users = [
  { id: "u1", role: "VENDOR", status: "ACTIVE", locked: false, tokenVersion: 0 },
  { id: "u2", role: "VENDOR", status: "ACTIVE", locked: false, tokenVersion: 0 },
  { id: "client", role: "USER", status: "ACTIVE", locked: false, tokenVersion: 0 },
  { id: "admin", role: "ADMIN", status: "ACTIVE", locked: false, tokenVersion: 0 },
  { id: "influencer", role: "INFLUENCER", status: "ACTIVE", locked: false, tokenVersion: 0 },
];
const vendors = [
  { id: "v1", userId: "u1", isActive: true, displayName: "V1" },
  { id: "v2", userId: "u2", isActive: true, displayName: "V2" },
];
let calls;
let paid;

const prisma = {
  user: { findUnique: async ({ where }) => users.find((u) => u.id === where.id) || null },
  vendor: {
    async findUnique({ where }) {
      const v = vendors.find((x) => (where.id ? x.id === where.id : x.userId === where.userId));
      return v ? { ...v, user: users.find((u) => u.id === v.userId) } : null;
    },
  },
  vendorMeeting: {
    findFirst: async ({ where }) => (where.id === "m-v1" && where.vendorId === "v1" ? { id: "m-v1" } : null),
  },
};
mock.module("../db.js", { namedExports: { prisma }, defaultExport: prisma });

const record = (name) => async (args) => {
  calls.push([name, args]);
  return name === "getVendorPlanServices" ? { plan: { code: "pro" } } : name === "listAvailableSlots" ? { days: [] } : { id: "m1" };
};
const effective = () => ({ planCode: paid ? "pro" : "basic", subscription: paid ? {} : null, inGrace: false, plan: {} });
mock.module("../services/effectivePlan.js", {
  namedExports: {
    getEffectivePlan: async () => effective(),
    planRights: (e) => ({ isPaidPlan: e.planCode !== "basic" }),
    loadEffectivePlanResolver: async () => () => effective(),
  },
});
mock.module("../services/planServices/vendorPlanServices.js", {
  namedExports: { getVendorPlanServices: record("getVendorPlanServices"), DOMAIN_STATUS_LABELS: {} },
});
const meetingFns = [
  "bookByVendor",
  "cancelByVendor",
  "listAvailableSlots",
  "rescheduleByVendor",
  "calendarView",
  "cancelByAdmin",
  "contactQueue",
  "createByAdmin",
  "getCalendar",
  "rescheduleByAdmin",
  "saveAvailability",
  "setOutcome",
  "updateNotes",
];
mock.module("../services/planServices/vendorMeetings.js", {
  namedExports: { ...Object.fromEntries(meetingFns.map((n) => [n, record(n)])), vendorMeetingView: (m) => m },
});
mock.module("../services/planServices/adminVendorSubscriptions.js", {
  namedExports: Object.fromEntries(
    ["addAdminNote", "getCollections", "getSubscriptionDetail", "getSubscriptionsSummary", "listSubscriptions"].map((n) => [n, record(n)])
  ),
});
mock.module("../services/planServices/domainRequests.js", {
  namedExports: Object.fromEntries(["addDomainRequestByAdmin", "reconcileDomainRequests", "updateDomainRequest", "submitExistingDomain"].map((n) => [n, record(n)])),
});
// rutele furnizorului pentru „păstrează magazinul activ” (domainService): simulat, fără tabelele domeniilor
class DomainError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
mock.module("../services/domains/domainService.js", { namedExports: { chooseKeptStore: record("chooseKeptStore"), DomainError } });
mock.module("../services/planServices/adminMeetings.js", {
  namedExports: { listMeetingsAdmin: record("listMeetingsAdmin"), searchVendorsAdmin: record("searchVendorsAdmin") },
});
mock.module("../payments/stripe.subscriptions.js", { namedExports: { listSubscriptionPayments: record("listSubscriptionPayments") } });

let server;
let base;

before(async () => {
  const { default: vendorRoutes } = await import("./vendorPlanServicesRoutes.js");
  const { default: adminRoutes } = await import("./adminPlanServicesRoutes.js");
  const app = express();
  app.use(express.json(), cookieParser());
  app.use("/api/vendors/me/plan-services", vendorRoutes);
  app.use("/api/admin", adminRoutes);
  server = http.createServer(app).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => server.close());
beforeEach(() => {
  calls = [];
  paid = true;
});

async function call(method, path, body, userId = "u1") {
  const user = users.find((u) => u.id === userId);
  const token = user && jwt.sign({ sub: user.id, role: user.role, tv: 0 }, process.env.JWT_SECRET);
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { cookie: `token=${token}`, authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}

const VENDOR_ROUTES = [
  ["GET", "/vendors/me/plan-services"],
  ["GET", "/vendors/me/plan-services/slots"],
  ["POST", "/vendors/me/plan-services/meetings", { startsAt: "2027-01-05T07:00:00.000Z", phone: "0722111222" }],
  ["POST", "/vendors/me/plan-services/meetings/m-v1/reschedule", { startsAt: "2027-01-05T07:30:00.000Z" }],
  ["POST", "/vendors/me/plan-services/meetings/m-v1/cancel"],
];

test("rutele furnizorului: doar un VENDOR autentificat (nu client, Admin sau influencer)", async () => {
  for (const [method, path, body] of VENDOR_ROUTES) {
    assert.equal((await call(method, path, body, "nimeni")).status, 401, `${method} ${path} fără sesiune`);
    for (const role of ["client", "admin", "influencer"]) {
      assert.equal((await call(method, path, body, role)).status, 403, `${method} ${path} ca ${role}`);
    }
  }
  assert.equal(calls.length, 0, "niciun serviciu apelat fără acces");
});

test("furnizorul lucrează doar pe contul lui: vendorId din sesiune, câmpuri străine respinse", async () => {
  const r = await call("POST", "/vendors/me/plan-services/meetings", { startsAt: "2027-01-05T07:00:00.000Z", phone: "0722111222" }, "u2");
  assert.equal(r.status, 200);
  assert.equal(calls[0][0], "bookByVendor");
  assert.equal(calls[0][1].vendorId, "v2");
  assert.equal(r.headers.get("cache-control"), "private, no-store");

  const forged = await call("POST", "/vendors/me/plan-services/meetings", { startsAt: "2027-01-05T07:00:00.000Z", phone: "0722111222", vendorId: "v1" }, "u2");
  assert.equal(forged.status, 400);

  await call("POST", "/vendors/me/plan-services/meetings/m-v1/cancel", null, "u2");
  assert.deepEqual([calls.at(-1)[0], calls.at(-1)[1].vendorId, calls.at(-1)[1].meetingId], ["cancelByVendor", "v2", "m-v1"]);
});

test("intervalele: doar cu abonament plătit; intervalul propriu se eliberează doar pentru programarea proprie", async () => {
  paid = false;
  assert.equal((await call("GET", "/vendors/me/plan-services/slots")).status, 403);
  paid = true;
  await call("GET", "/vendors/me/plan-services/slots?excludeMeetingId=m-v1", null, "u1");
  assert.equal(calls.at(-1)[1].excludeMeetingId, "m-v1");
  await call("GET", "/vendors/me/plan-services/slots?excludeMeetingId=m-v1", null, "u2");
  assert.equal(calls.at(-1)[1].excludeMeetingId, undefined);
});

const ADMIN_ROUTES = [
  ["GET", "/admin/vendor-subscriptions/summary"],
  ["GET", "/admin/vendor-subscriptions/collections"],
  ["GET", "/admin/vendor-subscriptions"],
  ["GET", "/admin/vendor-subscriptions/v1"],
  ["GET", "/admin/vendor-subscriptions/v1/payments"],
  ["POST", "/admin/vendor-subscriptions/v1/notes", { body: "x" }],
  ["POST", "/admin/vendor-subscriptions/v1/domain-requests", {}],
  ["POST", "/admin/vendor-subscriptions/reconcile-domains"],
  ["PATCH", "/admin/domain-requests/d1", { status: "IN_PROGRESS" }],
  ["GET", "/admin/meetings"],
  ["GET", "/admin/meetings/contact-queue"],
  ["GET", "/admin/meetings/vendors?q=at"],
  ["GET", "/admin/meetings/slots"],
  ["GET", "/admin/meetings/availability"],
  ["PUT", "/admin/meetings/availability", { revision: 1, availability: {} }],
  ["POST", "/admin/meetings", { vendorId: "v1", startsAt: "2027-01-05T07:00:00.000Z", phone: "0722111222" }],
  ["POST", "/admin/meetings/m1/reschedule", { startsAt: "2027-01-05T07:00:00.000Z" }],
  ["POST", "/admin/meetings/m1/cancel", {}],
  ["POST", "/admin/meetings/m1/outcome", { status: "COMPLETED" }],
  ["PATCH", "/admin/meetings/m1/notes", { notes: "x" }],
];

test("rutele Admin: doar ADMIN; furnizorii și clienții nu văd telefoane sau notițe", async () => {
  for (const [method, path, body] of ADMIN_ROUTES) {
    assert.equal((await call(method, path, body, "nimeni")).status, 401, `${method} ${path}`);
    for (const role of ["u1", "client", "influencer"]) assert.equal((await call(method, path, body, role)).status, 403, `${method} ${path} ca ${role}`);
  }
  assert.equal(calls.length, 0);
  for (const [method, path, body] of ADMIN_ROUTES) {
    const r = await call(method, path, body, "admin");
    assert.equal(r.status, 200, `${method} ${path}: ${JSON.stringify(r.body)}`);
  }
});

test("Admin nu poate schimba statusul unui abonament sau marca o plată achitată", async () => {
  for (const [method, path, body] of [
    ["PATCH", "/admin/vendor-subscriptions/v1", { status: "active" }],
    ["POST", "/admin/vendor-subscriptions/v1/mark-paid", {}],
    ["PUT", "/admin/vendor-subscriptions/v1", { status: "active" }],
  ]) {
    assert.equal((await call(method, path, body, "admin")).status, 404, `${method} ${path}`);
  }
  // rezultatul unei discuții acceptă doar Finalizată / Nu a răspuns
  assert.equal((await call("POST", "/admin/meetings/m1/outcome", { status: "SCHEDULED" }, "admin")).status, 400);
  assert.equal((await call("PATCH", "/admin/domain-requests/d1", { status: "PAID" }, "admin")).status, 400);
});
