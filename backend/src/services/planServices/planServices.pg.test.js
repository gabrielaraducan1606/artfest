// Abonamente Pro/Business + solicitări de domeniu + discuții telefonice, pe PostgreSQL REAL
// (lock-uri, indexuri parțiale, tranzacții) și Stripe în memorie (testkit/fakeStripeBilling.js).
//
// OPT-IN: rulează doar cu PLAN_SERVICES_PG_URL spre o bază LOCALĂ de test (host 127.0.0.1 / localhost,
// numele bazei conține „test”), cu schema completă + migrația 20261210180000 aplicate. Altfel se sare.
// Fără rețea: Stripe e simulat, mailerul e înlocuit (orice trimitere reală aruncă), fetch e blocat.
//
//   PLAN_SERVICES_PG_URL=postgresql://postgres@127.0.0.1:55443/planservices_test \
//   [PLAN_SERVICES_PRISMA_CLIENT=<director client generat>] \
//   node --experimental-test-module-mocks --test --test-concurrency=1 src/services/planServices/planServices.pg.test.js

import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const URL_ = process.env.PLAN_SERVICES_PG_URL || "";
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
  STRIPE_SECRET_KEY: "sk_test_fake",
  NODE_ENV: "test",
  SUBSCRIPTIONS_TEST_PURCHASE: "true",
});
for (const key of ["SUBSCRIPTION_INVOICING_MODE", "SUBSCRIPTION_MAINTENANCE_ENABLED", "SUBSCRIPTION_ADMIN_NOTIFY_EMAIL", "RESEND_API_KEY"]) delete process.env[key];

const skip = safe ? false : "PLAN_SERVICES_PG_URL lipsește sau nu e o bază locală de test";

const DAY = 86400;
const T0 = Date.UTC(2027, 0, 4, 6, 0) / 1000; // luni 4 ianuarie 2027, 08:00 ora României
let clock = T0;
const setClock = (t) => {
  clock = t;
};
const now = () => new Date(clock * 1000);

const sent = []; // emailurile „trimise” prin mailerul simulat
let db;
let fake;
let S;
let svc;

before(async () => {
  if (skip) return;
  globalThis.fetch = async () => {
    throw new Error("rețea blocată în test");
  };
  // mailerul real nu trebuie atins: toate funcțiile lui aruncă, iar cea folosită aici înregistrează
  const mailerUrl = new URL("../../lib/mailer.js", import.meta.url).href;
  const real = await import(mailerUrl);
  const namedExports = Object.fromEntries(
    Object.keys(real).map((k) => [k, typeof real[k] === "function" ? () => Promise.reject(new Error(`mailer real apelat: ${k}`)) : real[k]])
  );
  namedExports.sendPlanServiceEmail = async (args) => {
    if (args.failOnce) throw new Error("x");
    sent.push(args);
    return { messageId: `m${sent.length}` };
  };
  namedExports.buildPlanServiceEmail = real.buildPlanServiceEmail;
  mock.module(mailerUrl, { namedExports });

  const { createFakeStripeBilling } = await import("../../testkit/fakeStripeBilling.js");
  fake = createFakeStripeBilling({ getClock: () => clock, setClock });
  S = fake.S;
  fake.stripe.refunds = { list: async () => ({ data: [], has_more: false }) };

  const clientPath = process.env.PLAN_SERVICES_PRISMA_CLIENT;
  const { PrismaClient } = clientPath ? await import(pathToFileURL(`${clientPath}/index.js`).href) : await import("@prisma/client");
  db = new PrismaClient({ datasources: { db: { url: URL_ } } });

  svc = {
    ...(await import("../../payments/stripeSubscriptionSync.js")),
    ...(await import("../../payments/stripe.subscriptions.js")),
    ...(await import("./domainRequests.js")),
    ...(await import("./vendorMeetings.js")),
    ...(await import("./vendorPlanServices.js")),
    ...(await import("./adminVendorSubscriptions.js")),
    ...(await import("./planServiceJobs.js")),
    ...(await import("./planServiceNotifications.js")),
  };
});

after(async () => {
  await db?.$disconnect();
});

const TABLES = [
  "PlanServiceDispatch",
  "VendorAdminNote",
  "VendorMeeting",
  "MeetingCalendar",
  "VendorDomainRequest",
  "Notification",
  "SubscriptionOfferClaim",
  "SubscriptionOffer",
  "VendorSubscription",
  "SubscriptionPlan",
  "Product",
  "ServiceProfile",
  "VendorService",
  "ServiceType",
  "VendorBilling",
  "Vendor",
  "User",
];

let plans;
let seq = 0;

beforeEach(async () => {
  if (skip) return;
  setClock(T0);
  sent.length = 0;
  fake.reset();
  fake.stripe.refunds = { list: async () => ({ data: [], has_more: false }) };
  await db.$executeRawUnsafe(`TRUNCATE ${TABLES.map((t) => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE`);

  const { SUBSCRIPTION_PLAN_DEFINITIONS, stripeProductFor } = await import("../../config/subscriptionPlans.js");
  plans = {};
  for (const p of SUBSCRIPTION_PLAN_DEFINITIONS) {
    plans[p.code] = await db.subscriptionPlan.create({
      data: {
        ...structuredClone(p),
        stripeProductId: p.priceCents ? `prod_${p.code}` : null,
        stripePriceMonthId: p.priceCents ? fake.addPrice(`${p.code}_month`, "month", p.meta.pricing.monthPriceCents, `prod_${p.code}`) : null,
        stripePriceYearId: p.priceCents
          ? fake.addPrice(`${p.code}_year`, "year", p.meta.pricing.yearPriceCents, stripeProductFor(`prod_${p.code}`, "year"))
          : null,
      },
    });
  }
  await db.serviceType.create({ data: { code: "products", name: "Produse" } });
});

async function makeVendor(name, { store = true, phone = "0722 000 111" } = {}) {
  seq += 1;
  const user = await db.user.create({ data: { email: `${name}${seq}@example.com`, passwordHash: "x", role: "VENDOR", firstName: name } });
  const vendor = await db.vendor.create({ data: { userId: user.id, displayName: `Atelier ${name}`, phone, isActive: true } });
  // „Date facturare” complete (inclusiv județ / localitate): cerute la orice achiziție nouă de abonament plătit
  await db.vendorBilling.create({
    data: {
      vendorId: vendor.id,
      sellerType: "independent_creator",
      vendorName: `Atelier ${name}`,
      address: "Str. Test 1",
      county: "Cluj",
      city: "Cluj-Napoca",
      email: `${name}${seq}@example.com`,
      contactPerson: name,
      phone,
    },
  });
  let service = null;
  if (store) service = await addStore(vendor.id, name);
  return { user, vendor, service };
}

async function addStore(vendorId, name) {
  const type = await db.serviceType.findUnique({ where: { code: "products" } });
  seq += 1;
  return db.vendorService.create({
    data: { vendorId, typeId: type.id, status: "ACTIVE", isActive: true, profile: { create: { slug: `${name}-${seq}`, displayName: `Magazin ${name}` } } },
  });
}

/** Cumpărare prin fluxul existent: Checkout -> plată -> sincronizare (ca webhook-ul). */
async function subscribe(vendor, { plan = "pro", period = "month", works = true } = {}) {
  await svc.createSubscriptionCheckoutSession({ vendorId: vendor.id, userId: "u", planCode: plan, period, db, stripe: fake.stripe, now: now() });
  const { sub } = fake.payCheckout({ works });
  const row = await svc.syncStripeSubscription(sub.id, { db, stripe: fake.stripe, now: now() });
  return { sub, row };
}
const sync = (sub) => svc.syncStripeSubscription(sub.id, { db, stripe: fake.stripe, now: now() });

/** Abonament plătit direct în DB (pentru testele de programări cu mulți furnizori). */
async function paidRow(vendorId, planCode = "pro", { period = "month", offer = null, status = "active" } = {}) {
  seq += 1;
  const row = await db.vendorSubscription.create({
    data: {
      vendorId,
      planId: plans[planCode].id,
      status,
      startAt: new Date((clock - 10 * DAY) * 1000),
      endAt: new Date((clock + 20 * DAY) * 1000),
      stripeSubscriptionId: `sub_db_${seq}`,
      stripeCustomerId: `cus_db_${seq}`,
      meta: {
        planCode,
        period,
        priceCents: period === "year" ? plans[planCode].meta.pricing.yearPriceCents : plans[planCode].priceCents,
        lastPaidInvoiceId: `in_db_${seq}`,
        lastPaidAt: new Date((clock - 10 * DAY) * 1000).toISOString(),
        offer,
      },
    },
    include: { plan: true },
  });
  await svc.onSubscriptionSynced({ db, row, now: now() });
  return row;
}

const requestsOf = (vendorId) => db.vendorDomainRequest.findMany({ where: { vendorId } });
const dispatches = (kind) => db.planServiceDispatch.findMany({ where: { kind } });
const firstSlots = async (n = 1) => {
  const { days } = await svc.listAvailableSlots({ db, now: now() });
  return days.flatMap((d) => d.slots).slice(0, n);
};
const rejectsWith = async (promise, code) => {
  await assert.rejects(promise, (e) => {
    assert.equal(e.code, code, e.message);
    return true;
  });
};

/* ---------- activare și solicitarea de domeniu ---------- */

test("activarea vine doar din plata confirmată; solicitare + bun venit + Admin, o singură dată", { skip }, async () => {
  const { vendor, service } = await makeVendor("ana");
  const admin = await db.user.create({ data: { email: "admin@example.com", passwordHash: "x", role: "ADMIN" } });

  // Checkout deschis, neplătit: nimic
  await svc.createSubscriptionCheckoutSession({ vendorId: vendor.id, userId: "u", planCode: "pro", period: "month", db, stripe: fake.stripe, now: now() });
  assert.equal((await requestsOf(vendor.id)).length, 0);
  assert.equal((await svc.getVendorPlanServices({ db, vendorId: vendor.id, now: now() })).plan.isPaidPlan, false);

  const { sub } = fake.payCheckout();
  const row = await sync(sub);
  assert.equal(row.status, "active");
  assert.ok(row.meta.lastPaidAt, "data ultimei plăți e salvată pentru Admin");

  const [request] = await requestsOf(vendor.id);
  assert.equal(request.slot, 1);
  assert.equal(request.serviceId, service.id);
  assert.equal(request.planCode, "pro");
  assert.equal(request.triggerInvoiceId, row.meta.lastPaidInvoiceId);

  // webhookuri duplicate, inclusiv simultane
  await Promise.all([sync(sub), sync(sub), sync(sub), sync(sub)]);
  await sync(sub);
  assert.equal((await requestsOf(vendor.id)).length, 1);
  assert.equal(sent.filter((m) => m.kind === "subscription_welcome").length, 1);
  assert.equal((await dispatches("admin_domain_request")).length, 1);
  assert.equal(await db.notification.count({ where: { userId: admin.id } }), 1);
  assert.equal(await db.notification.count({ where: { vendorId: vendor.id } }), 1);

  const welcome = sent.find((m) => m.kind === "subscription_welcome");
  assert.equal(welcome.planName, "Pro");
  assert.equal(welcome.idempotencyKey, `subscription_welcome:${row.id}`);
  assert.match(welcome.to, /@example\.com$/);

  const view = await svc.getVendorPlanServices({ db, vendorId: vendor.id, now: now() });
  assert.equal(view.plan.isPaidPlan, true);
  assert.equal(view.domainRequests[0].status, "OPEN");
  assert.equal(view.canSchedule, true);
  assert.equal(view.defaultPhone, "0722 000 111");
  assert.equal(view.storeBuilder.publishAvailable, false, "publicarea independentă nu e activată");
  assert.ok(view.benefits.preparing.some((b) => /Publicarea/.test(b)));
});

test("plata eșuată la prima încercare și Checkout abandonat: fără acces și fără solicitare", { skip }, async () => {
  const { vendor } = await makeVendor("bogdan");
  await svc.createSubscriptionCheckoutSession({ vendorId: vendor.id, userId: "u", planCode: "pro", period: "month", db, stripe: fake.stripe, now: now() });
  const { sub } = fake.payCheckout({ works: false });
  const row = await sync(sub);
  assert.equal(row.status, "pending");
  assert.equal((await requestsOf(vendor.id)).length, 0);

  const { vendor: other } = await makeVendor("carmen");
  await svc.createSubscriptionCheckoutSession({ vendorId: other.id, userId: "u", planCode: "business", period: "year", db, stripe: fake.stripe, now: now() });
  const session = [...S.sessions.values()].at(-1);
  await fake.stripe.checkout.sessions.expire(session.id);
  await svc.syncCheckoutSession({ ...(await fake.stripe.checkout.sessions.retrieve(session.id)) }, { db, stripe: fake.stripe, now: now() });
  assert.equal((await requestsOf(other.id)).length, 0);
  assert.equal(sent.length, 0);
  await rejectsWith(svc.bookByVendor({ db, vendorId: other.id, userId: "u", input: { startsAt: (await firstSlots())[0].startsAt, phone: "0722000111" }, now: now() }), "plan_required");
});

test("reînnoiri, plată eșuată la reînnoire, schimbare de plan, anulare și reactivare: o singură solicitare", { skip }, async () => {
  const { vendor } = await makeVendor("dana");
  const { sub } = await subscribe(vendor, { plan: "pro", period: "month" });
  for (let i = 0; i < 3; i += 1) {
    fake.renew(sub);
    await sync(sub);
  }
  fake.renew(sub, { works: false }); // reînnoire neplătită
  assert.equal((await sync(sub)).status, "past_due");
  fake.payOpenInvoice(sub);
  S.cardWorks = true; // cardul a fost actualizat de furnizor
  await sync(sub);

  // upgrade Pro -> Business în același abonament
  const preview = await svc.previewSubscriptionChange({ vendorId: vendor.id, planCode: "business", period: "month", db, stripe: fake.stripe, now: now() });
  await svc.changeSubscription({ vendorId: vendor.id, planCode: "business", period: "month", prorationDate: preview.prorationDate, db, stripe: fake.stripe, now: now() });
  assert.equal((await sync(sub)).plan.code, "business");

  // anulare, expirare, abonament nou: tot o singură solicitare (reactivarea nu dă domeniu nou)
  await svc.cancelSubscription({ vendorId: vendor.id, db, stripe: fake.stripe, now: now() });
  fake.renew(sub);
  assert.equal((await sync(sub)).status, "canceled");
  setClock(clock + 40 * DAY);
  const second = await subscribe(vendor, { plan: "pro", period: "year" });
  assert.equal(second.row.status, "active");

  const requests = await requestsOf(vendor.id);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].planCode, "pro");
  // bun venit: o dată per abonament plătit (al doilea abonament = confirmare nouă)
  assert.equal(sent.filter((m) => m.kind === "subscription_welcome").length, 2);
  assert.equal((await dispatches("admin_domain_request")).length, 1);
});

test("abonament anual și oferta de lansare existentă", { skip }, async () => {
  const { LAUNCH_OFFER } = await import("../../config/subscriptionPlans.js");
  S.coupons.set(LAUNCH_OFFER.stripeCouponId, {
    id: LAUNCH_OFFER.stripeCouponId,
    valid: true,
    amount_off: 5000,
    currency: "ron",
    duration: "repeating",
    duration_in_months: 12,
    applies_to: { products: ["prod_pro"] },
  });
  await db.subscriptionOffer.create({ data: { code: LAUNCH_OFFER.code, enabled: true, maxClaims: 20 } });

  const { vendor: promo } = await makeVendor("elena");
  const { row } = await subscribe(promo, { plan: "pro", period: "month" });
  assert.ok(row.meta.offer, "oferta aplicată");
  const { vendor: yearly } = await makeVendor("florin");
  await subscribe(yearly, { plan: "business", period: "year" });

  assert.equal((await requestsOf(promo.id)).length, 1);
  assert.equal((await requestsOf(yearly.id)).length, 1);
  const welcomePromo = sent.find((m) => m.kind === "subscription_welcome" && m.planName === "Pro");
  assert.equal(welcomePromo.priceLabel, "99 lei/lună");

  const summary = await svc.getSubscriptionsSummary({ db, now: now() });
  assert.equal(summary.counts.pro, 1);
  assert.equal(summary.counts.business, 1);
  assert.equal(summary.counts.monthly, 1);
  assert.equal(summary.counts.yearly, 1);
  assert.equal(summary.counts.promotional, 1);
  // 99 lei lunar + 2990 lei / 12
  assert.equal(summary.recurring.mrrCents, 9900 + Math.round(299000 / 12));

  const list = await svc.listSubscriptions({ db, now: now(), query: { promo: "1" } });
  assert.equal(list.total, 1);
  assert.equal(list.items[0].priceCents, 9900);
  assert.equal(list.items[0].domainStatus, "OPEN");
});

test("magazinul creat după plată se asociază ulterior", { skip }, async () => {
  const { vendor } = await makeVendor("gabi", { store: false });
  await subscribe(vendor);
  assert.equal((await requestsOf(vendor.id))[0].serviceId, null);
  const service = await addStore(vendor.id, "gabi");
  await svc.getVendorPlanServices({ db, vendorId: vendor.id, now: now() });
  assert.equal((await requestsOf(vendor.id))[0].serviceId, service.id);
});

test("recuperare: plată sincronizată înaintea migrației", { skip }, async () => {
  const { vendor } = await makeVendor("horia");
  await db.vendorSubscription.create({
    data: {
      vendorId: vendor.id,
      planId: plans.pro.id,
      status: "active",
      startAt: now(),
      endAt: new Date((clock + 30 * DAY) * 1000),
      stripeSubscriptionId: "sub_old",
      meta: { planCode: "pro", period: "month", lastPaidInvoiceId: "in_old" },
    },
  });
  const result = await svc.reconcileDomainRequests({ db, now: now() });
  assert.equal(result.created, 1);
  assert.equal((await svc.reconcileDomainRequests({ db, now: now() })).created, 0);
  assert.equal(sent.filter((m) => m.kind === "subscription_welcome").length, 0, "fără bun venit retroactiv");
});

/* ---------- programări ---------- */

test("programări simultane pentru același interval: exact una reușește", { skip }, async () => {
  const vendors = [];
  for (let i = 0; i < 8; i += 1) {
    const { vendor } = await makeVendor(`v${i}`);
    await paidRow(vendor.id);
    vendors.push(vendor);
  }
  const [slot] = await firstSlots();
  const results = await Promise.allSettled(
    vendors.map((v) => svc.bookByVendor({ db, vendorId: v.id, userId: "u", input: { startsAt: slot.startsAt, phone: "0722 111 222" }, now: now() }))
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(results.filter((r) => r.status === "rejected").every((r) => r.reason.code === "slot_unavailable"));
  assert.equal(await db.vendorMeeting.count({ where: { status: "SCHEDULED" } }), 1);
  // intervalul ocupat nu mai apare
  assert.ok(!(await firstSlots(40)).some((s) => s.startsAt === slot.startsAt));
});

test("același furnizor, cereri simultane pe intervale diferite: o singură programare activă", { skip }, async () => {
  const { vendor } = await makeVendor("ioana");
  await paidRow(vendor.id);
  const slots = await firstSlots(5);
  const results = await Promise.allSettled(
    slots.map((s) => svc.bookByVendor({ db, vendorId: vendor.id, userId: "u", input: { startsAt: s.startsAt, phone: "0722111222" }, now: now() }))
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(results.filter((r) => r.status === "rejected").every((r) => r.reason.code === "already_scheduled"));
});

test("indexurile parțiale resping o suprapunere scrisă direct (a doua linie de apărare)", { skip }, async () => {
  const { vendor } = await makeVendor("jana");
  await paidRow(vendor.id);
  const [slot] = await firstSlots();
  const meeting = await svc.bookByVendor({ db, vendorId: vendor.id, userId: "u", input: { startsAt: slot.startsAt, phone: "0722111222" }, now: now() });
  await assert.rejects(
    db.vendorMeeting.create({
      data: { ...meeting, id: undefined, createdAt: undefined, updatedAt: undefined, domainRequestId: null, rescheduledFromId: null },
    }),
    (e) => e.code === "P2002"
  );
});

test("reprogramare și anulare; lista „de contactat” fără sarcini duble", { skip }, async () => {
  const { vendor } = await makeVendor("laura");
  const { vendor: other } = await makeVendor("mihai");
  await paidRow(vendor.id);
  await paidRow(other.id);

  let queue = await svc.contactQueue({ db, now: now() });
  assert.deepEqual(queue.map((q) => q.vendorId).sort(), [vendor.id, other.id].sort());

  const [a, b] = await firstSlots(2);
  const first = await svc.bookByVendor({ db, vendorId: vendor.id, userId: "u", input: { startsAt: a.startsAt, phone: "0722111222", preferredDomain: "Atelier-Laura" }, now: now() });
  assert.equal(first.preferredDomain, "atelier-laura.ro");
  assert.equal((await requestsOf(vendor.id))[0].preferredDomain, "atelier-laura.ro");
  queue = await svc.contactQueue({ db, now: now() });
  assert.deepEqual(queue.map((q) => q.vendorId), [other.id], "programarea scoate furnizorul din „de contactat”");

  const moved = await svc.rescheduleByVendor({ db, vendorId: vendor.id, userId: "u", meetingId: first.id, input: { startsAt: b.startsAt }, now: now() });
  assert.equal(moved.rescheduledFromId, first.id);
  assert.equal((await db.vendorMeeting.findUnique({ where: { id: first.id } })).status, "CANCELLED");
  // intervalul eliberat poate fi luat de altcineva
  const taken = await svc.bookByVendor({ db, vendorId: other.id, userId: "u", input: { startsAt: a.startsAt, phone: "0733111222" }, now: now() });
  assert.equal(taken.status, "SCHEDULED");

  // alt furnizor nu poate atinge programarea
  await rejectsWith(svc.cancelByVendor({ db, vendorId: other.id, meetingId: moved.id, now: now() }), "meeting_not_found");
  await rejectsWith(svc.rescheduleByVendor({ db, vendorId: other.id, userId: "u", meetingId: moved.id, input: { startsAt: b.startsAt }, now: now() }), "meeting_not_found");

  await svc.cancelByVendor({ db, vendorId: vendor.id, meetingId: moved.id, now: now() });
  queue = await svc.contactQueue({ db, now: now() });
  assert.deepEqual(queue.map((q) => q.vendorId), [vendor.id], "anularea îl readuce în listă");

  // domeniul rezolvat -> nu mai apare
  await svc.updateDomainRequest({ db, id: (await requestsOf(vendor.id))[0].id, input: { status: "COMPLETED", configuredDomain: "atelier-laura.ro" }, now: now() });
  assert.deepEqual(await svc.contactQueue({ db, now: now() }), []);
  await rejectsWith(svc.bookByVendor({ db, vendorId: vendor.id, userId: "u", input: { startsAt: b.startsAt, phone: "0722111222" }, now: now() }), "no_domain_request");

  const kinds = sent.map((m) => m.kind);
  assert.deepEqual(
    kinds.filter((k) => k.startsWith("meeting_")),
    ["meeting_confirmed", "meeting_rescheduled", "meeting_confirmed", "meeting_cancelled"]
  );
});

test("zile și ore indisponibile, trecut, telefon invalid", { skip }, async () => {
  const { vendor } = await makeVendor("nina");
  await paidRow(vendor.id);
  const book = (startsAt, phone = "0722111222") => svc.bookByVendor({ db, vendorId: vendor.id, userId: "u", input: { startsAt, phone }, now: now() });

  await rejectsWith(book("2027-01-09T07:00:00.000Z"), "slot_unavailable"); // sâmbătă
  await rejectsWith(book("2027-01-05T15:00:00.000Z"), "slot_unavailable"); // 17:00 local
  await rejectsWith(book("2027-01-04T06:00:00.000Z"), "slot_unavailable"); // acum, sub preaviz
  await rejectsWith(book("2027-01-05T06:10:00.000Z"), "slot_unavailable"); // nu e început de interval
  await rejectsWith(book("2027-01-05T07:00:00.000Z", "12"), "invalid_phone");

  // zi liberă și interval blocat, din Admin
  const calendar = await svc.getCalendar({ db });
  await svc.saveAvailability({
    db,
    revision: calendar.revision,
    availability: {
      ...svc.calendarView(calendar).availability,
      daysOff: ["2027-01-05"],
      blocked: [{ start: "2027-01-06T06:00:00Z", end: "2027-01-06T08:00:00Z", reason: "training" }],
    },
  });
  await rejectsWith(book("2027-01-05T07:00:00.000Z"), "slot_unavailable");
  await rejectsWith(book("2027-01-06T06:30:00.000Z"), "slot_unavailable");
  await rejectsWith(svc.saveAvailability({ db, revision: calendar.revision, availability: svc.calendarView(calendar).availability }), "availability_conflict");
  const ok = await book("2027-01-06T08:00:00.000Z");
  assert.equal(ok.durationMinutes, 30);
});

test("ora de vară: 08:00 local pe 29 martie 2027 se salvează 05:00 UTC", { skip }, async () => {
  setClock(Date.UTC(2027, 2, 26, 5, 0) / 1000);
  const { vendor } = await makeVendor("oana");
  await paidRow(vendor.id);
  const meeting = await svc.bookByVendor({ db, vendorId: vendor.id, userId: "u", input: { startsAt: "2027-03-29T05:00:00.000Z", phone: "0722111222" }, now: now() });
  assert.equal(meeting.startsAt.toISOString(), "2027-03-29T05:00:00.000Z");
  const moved = await svc.rescheduleByVendor({ db, vendorId: vendor.id, userId: "u", meetingId: meeting.id, input: { startsAt: "2027-03-29T06:00:00.000Z" }, now: now() });
  assert.equal(moved.startsAt.toISOString(), "2027-03-29T06:00:00.000Z"); // 09:00 local
  // 04:30 UTC luni (vara) = 07:30 local, înainte de program
  const { vendor: v2 } = await makeVendor("paul");
  await paidRow(v2.id);
  await rejectsWith(svc.bookByVendor({ db, vendorId: v2.id, userId: "u", input: { startsAt: "2027-03-29T04:30:00.000Z", phone: "0722111222" }, now: now() }), "slot_unavailable");
});

test("Admin: programare manuală, suprapuneri, rezultat, notițe; reamintire o singură dată", { skip }, async () => {
  const { vendor } = await makeVendor("radu");
  await paidRow(vendor.id, "business");
  const [slot] = await firstSlots();

  // în afara programului (stabilit telefonic), dar nu suprapus
  const manual = await svc.createByAdmin({
    db,
    adminUserId: "admin",
    input: { vendorId: vendor.id, startsAt: "2027-01-05T16:00:00.000Z", phone: "0722111222", outsideHours: true, internalNotes: "a cerut seara" },
    now: now(),
  });
  assert.equal(manual.createdByRole, "ADMIN");
  assert.equal(manual.internalNotes, "a cerut seara");
  const { vendor: other } = await makeVendor("sara");
  await paidRow(other.id);
  await rejectsWith(
    svc.createByAdmin({ db, adminUserId: "admin", input: { vendorId: other.id, startsAt: "2027-01-05T16:15:00.000Z", phone: "0722111222", outsideHours: true }, now: now() }),
    "slot_unavailable"
  );
  // furnizorul nu își poate face a doua programare activă
  await rejectsWith(svc.bookByVendor({ db, vendorId: vendor.id, userId: "u", input: { startsAt: slot.startsAt, phone: "0722111222" }, now: now() }), "already_scheduled");

  // vendorul nu vede notițele interne
  const view = await svc.getVendorPlanServices({ db, vendorId: vendor.id, now: now() });
  assert.equal(view.meeting.id, manual.id);
  assert.equal(view.meeting.internalNotes, undefined);
  assert.equal(view.meeting.createdBy, "artfest");

  await rejectsWith(svc.setOutcome({ db, meetingId: manual.id, status: "COMPLETED", now: now() }), "meeting_in_future");

  // reamintire: în fereastra de 24h, o singură dată
  setClock(Date.UTC(2027, 0, 4, 18, 0) / 1000);
  assert.equal((await svc.runMeetingReminders({ db, now: now() })).sent, 1);
  assert.equal((await svc.runMeetingReminders({ db, now: now() })).sent, 0);
  assert.equal(sent.filter((m) => m.kind === "meeting_reminder").length, 1);

  setClock(Date.UTC(2027, 0, 5, 17, 0) / 1000);
  const done = await svc.setOutcome({ db, meetingId: manual.id, status: "NO_ANSWER", adminUserId: "admin", now: now() });
  assert.equal(done.status, "NO_ANSWER");
  await svc.updateNotes({ db, meetingId: manual.id, notes: "revenim joi" });
  // după „nu a răspuns”, furnizorul revine în „de contactat”
  assert.ok((await svc.contactQueue({ db, now: now() })).some((q) => q.vendorId === vendor.id));

  // Business: al doilea domeniu doar manual, cel mult 3
  await addStore(vendor.id, "radu2");
  const second = await svc.addDomainRequestByAdmin({ db, vendorId: vendor.id, now: now() });
  assert.equal(second.slot, 2);
  await svc.addDomainRequestByAdmin({ db, vendorId: vendor.id, now: now() });
  await rejectsWith(svc.addDomainRequestByAdmin({ db, vendorId: vendor.id, now: now() }), "domain_limit_reached");
  const { vendor: pro } = await makeVendor("tudor");
  await paidRow(pro.id, "pro");
  await rejectsWith(svc.addDomainRequestByAdmin({ db, vendorId: pro.id, now: now() }), "domain_limit_reached");
});

test("emailuri eșuate: reluate cu aceeași cheie, fără dubluri", { skip }, async () => {
  const { vendor } = await makeVendor("ursu");
  await paidRow(vendor.id);
  const [slot] = await firstSlots();
  const failing = { mailer: { sendPlanServiceEmail: async () => Promise.reject(new Error("smtp down")) } };
  const meeting = await svc.bookByVendor({ db, vendorId: vendor.id, userId: "u", input: { startsAt: slot.startsAt, phone: "0722111222" }, now: now(), deps: failing });
  const key = `meeting_confirmed:${meeting.id}`;
  assert.equal((await db.planServiceDispatch.findUnique({ where: { key } })).status, "FAILED");

  setClock(clock + 15 * 60);
  const recorded = [];
  const working = { mailer: { sendPlanServiceEmail: async (a) => recorded.push(a) } };
  assert.equal((await svc.retryFailedPlanServiceEvents({ db, now: now(), deps: working })).sent, 1);
  assert.equal((await svc.retryFailedPlanServiceEvents({ db, now: now(), deps: working })).retried, 0);
  assert.equal(recorded[0].idempotencyKey, key);
  assert.equal((await svc.dispatchPlanServiceEvent({ db, kind: "meeting_confirmed", refId: meeting.id, now: now(), deps: working })).status, "DUPLICATE");
});

test("compatibilitate: furnizor Basic existent, fără abonament plătit", { skip }, async () => {
  const { vendor } = await makeVendor("vlad");
  await db.vendorSubscription.create({ data: { vendorId: vendor.id, planId: plans.basic.id, status: "active", startAt: now(), endAt: new Date((clock + 365 * DAY) * 1000) } });
  const view = await svc.getVendorPlanServices({ db, vendorId: vendor.id, now: now() });
  assert.equal(view.plan.code, "basic");
  assert.equal(view.canSchedule, false);
  assert.deepEqual(view.domainRequests, []);
  assert.equal(view.benefits, null);
  const summary = await svc.getSubscriptionsSummary({ db, now: now() });
  assert.equal(summary.counts.basic, 1);
  assert.equal((await svc.listSubscriptions({ db, now: now() })).total, 0);
  assert.equal((await requestsOf(vendor.id)).length, 0);
});

test("fișa Admin: istoric, solicitări, programări, notițe, loc pentru credite AI", { skip }, async () => {
  const { vendor } = await makeVendor("zoe");
  const { sub } = await subscribe(vendor, { plan: "pro", period: "month" });
  fake.renew(sub);
  await sync(sub);
  await svc.addAdminNote({ db, vendorId: vendor.id, body: "  preferă după-amiaza  ", authorUserId: "admin" });
  const detail = await svc.getSubscriptionDetail({ db, vendorId: vendor.id, now: now() });
  assert.equal(detail.subscription.planCode, "pro");
  assert.equal(detail.subscription.status, "active");
  assert.equal(detail.domainRequests.length, 1);
  assert.equal(detail.notes[0].body, "preferă după-amiaza");
  assert.equal(detail.counts.stores, 1);
  // portofelul de credite AI: doar citit (fără rând -> se creează la prima utilizare; fără tabel -> indisponibil)
  assert.equal(typeof detail.aiCredits.available, "boolean");
  assert.ok(detail.aiCredits.wallet == null, "fișa Admin nu creează portofelul");
  assert.ok(detail.aiCredits.note);
  assert.ok(detail.history.some((h) => h.kind === "start"));

  const collections = await svc.getCollections({ db, stripe: fake.stripe, from: new Date((T0 - DAY) * 1000), to: new Date((clock + DAY) * 1000), now: now() });
  assert.equal(collections.invoices, 2);
  assert.equal(collections.collectedCents, 2 * 14900);
});
