// src/payments/orchestrator.test.js
//
// Teste deterministe pentru createPaymentForOrder() - protecția
// CENTRALĂ obligatorie pentru ORICE flux de plată CARD (creare
// comandă, retry payment, accept ofertă din assistant).
//
// Mocăm STRICT "../db.js" (Prisma) și "../lib/stripe.js" (Stripe
// client) cu node:test mock.module - restul e codul REAL de
// producție (orchestrator.js + vendorStripeStatus.js, neatinse).
//
// IMPORTANT: mock.module + import dinamic afectează doar modulele
// încărcate DUPĂ înregistrarea mock-ului; orchestrator.js importă
// static "./vendorStripeStatus.js", care la rândul lui importă
// "../db.js" - dacă am re-importa orchestrator.js cu query string
// nou la fiecare test, vendorStripeStatus.js ar rămâne cache-uit
// cu legătura din PRIMUL import. De aceea înregistrăm mock-urile o
// singură dată, importăm orchestrator.js o singură dată, și
// mutăm starea fake-db-ului (mutabilă) între teste.
//
// Rulare: node --experimental-test-module-mocks --test src/payments/orchestrator.test.js

process.env.DATABASE_URL =
  "postgresql://test:test@127.0.0.1:5"; // niciodată contactat cu adevărat
process.env.APP_URL = "https://app.test";

import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";

function readyVendor(id, overrides = {}) {
  return {
    id,
    stripeAccountId: `acct_${id}`,
    stripeChargesEnabled: true,
    stripePayoutsEnabled: true,
    stripeDetailsSubmitted: true,
    stripeConnectStatus: "enabled",
    ...overrides,
  };
}

/* =========================================================
   Fake DB mutabil - o singură instanță, reconfigurată per test
========================================================= */
let shipments = [];
let vendors = [];

const fakeDb = {
  __setShipments(rows) {
    shipments = rows;
  },
  __setVendors(rows) {
    vendors = rows;
  },

  shipment: {
    findMany: async ({ where: { orderId } }) =>
      shipments
        .filter((s) => s.orderId === orderId)
        .map((s) => ({ vendorId: s.vendorId })),
  },

  vendor: {
    findMany: async ({ where: { id: { in: ids } } }) =>
      vendors.filter((v) => ids.includes(v.id)).map((v) => ({ ...v })),
  },

  order: {
    // starea comenzii recitită înainte de orice sesiune nouă (implicit: CARD, PENDING, neplătită)
    findUnique: async ({ where: { id } }) =>
      orderStates[id] === null
        ? null
        : { id, createdAt: new Date(Date.now() - 60 * 1000), status: "PENDING", paidAt: null, paymentMethod: "CARD", stripeChargeId: null, stripeCheckoutSessionId: null, stripePaymentIntentId: null, ...orderStates[id] },
    update: async ({ where: { id }, data }) => ({ id, ...data }),
    // salvarea condiționată a sesiunii (comandă încă PENDING și neplătită)
    updateMany: async ({ where: { id } }) => ({ count: fakeDb.__notPayable?.has(id) ? 0 : 1 }),
  },
};

let lastSessionCreateArgs = null;
let lastSessionCreateOptions = null;
const expiredSessions = [];
// sesiunile existente în Stripe (listate înainte de o sesiune nouă) și intențiile lor de plată
let stripeSessions = [];
let stripeIntents = {};
let listFails = false;
let createError = null;
const orderStates = {};
// idempotența Stripe: aceeași cheie -> aceeași sesiune
const idempotent = new Map();
let createCount = 0;

// starea reală a conturilor Connect, confirmată înainte de orice plată cu cardul
const activeAccount = { charges_enabled: true, payouts_enabled: true, details_submitted: true, capabilities: { transfers: "active" } };
let accountOverrides = {};

const fakeStripe = {
  accounts: { retrieve: async (id) => ({ id, ...activeAccount, ...accountOverrides[id] }) },
  checkout: {
    sessions: {
      expire: async (id) => {
        expiredSessions.push(id);
        const s = stripeSessions.find((x) => x.id === id);
        if (s && s.status === "open") s.status = "expired";
        return { id, status: "expired" };
      },
      list: async () => {
        if (listFails) throw new Error("stripe down");
        return { data: stripeSessions.map((s) => ({ ...s })), has_more: false };
      },
      retrieve: async (id) => stripeSessions.find((s) => s.id === id) || { id, status: "expired", payment_status: "unpaid", metadata: {} },
      create: async (opts, options = {}) => {
        lastSessionCreateArgs = opts;
        lastSessionCreateOptions = options;
        if (createError) throw createError;
        if (options.idempotencyKey && idempotent.has(options.idempotencyKey)) return idempotent.get(options.idempotencyKey);
        createCount += 1;
        const id = createCount === 1 ? "cs_test_1" : `cs_test_${createCount}`;
        const session = { id, url: `https://checkout.stripe.test/${id}` };
        if (options.idempotencyKey) idempotent.set(options.idempotencyKey, session);
        return session;
      },
    },
  },
  paymentIntents: { retrieve: async (id) => stripeIntents[id] || { id, status: "requires_payment_method" } },
};

function resetStripe() {
  stripeSessions = [];
  stripeIntents = {};
  listFails = false;
  createError = null;
  idempotent.clear();
  createCount = 0;
  expiredSessions.length = 0;
}

mock.module("../db.js", {
  namedExports: { prisma: fakeDb },
});

mock.module("../lib/stripe.js", {
  namedExports: { stripe: fakeStripe },
});

const { createPaymentForOrder, checkoutSessionIdempotencyKey } = await import("./orchestrator.js");

beforeEach(() => resetStripe());

/* =========================================================
   E. createPaymentForOrder cu vendor fără Stripe -> blocat
========================================================= */
test("E. createPaymentForOrder: vendor fără Stripe -> CardPaymentUnavailableError", async () => {
  fakeDb.__setShipments([{ orderId: "order-1", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a", { stripeAccountId: null })]);

  await assert.rejects(
    () =>
      createPaymentForOrder({
        id: "order-1",
        total: 100,
        currency: "RON",
        userId: "user-1",
      }),
    (err) => {
      assert.equal(err.code, "vendor_stripe_not_active");
      assert.equal(err.status, 400);
      return true;
    }
  );
});

/* =========================================================
   I/J/K, la nivelul fluxului complet de plată
========================================================= */
test("I. chargesEnabled=false -> blocat prin createPaymentForOrder", async () => {
  fakeDb.__setShipments([{ orderId: "order-1", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([
    readyVendor("vendor-a", { stripeChargesEnabled: false }),
  ]);

  await assert.rejects(() =>
    createPaymentForOrder({ id: "order-1", total: 100, userId: "user-1" })
  );
});

test("J. payoutsEnabled=false -> blocat prin createPaymentForOrder", async () => {
  fakeDb.__setShipments([{ orderId: "order-1", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([
    readyVendor("vendor-a", { stripePayoutsEnabled: false }),
  ]);

  await assert.rejects(() =>
    createPaymentForOrder({ id: "order-1", total: 100, userId: "user-1" })
  );
});

test("K. connectStatus='restricted' -> blocat prin createPaymentForOrder", async () => {
  fakeDb.__setShipments([{ orderId: "order-1", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([
    readyVendor("vendor-a", { stripeConnectStatus: "restricted" }),
  ]);

  await assert.rejects(() =>
    createPaymentForOrder({ id: "order-1", total: 100, userId: "user-1" })
  );
});

/* =========================================================
   C. Multi-vendor, unul fără Stripe -> blocat integral
========================================================= */
test("C. multi-vendor, unul fără Stripe -> blocat integral", async () => {
  fakeDb.__setShipments([
    { orderId: "order-1", vendorId: "vendor-a" },
    { orderId: "order-1", vendorId: "vendor-b" },
  ]);
  fakeDb.__setVendors([
    readyVendor("vendor-a"),
    readyVendor("vendor-b", { stripeDetailsSubmitted: false }),
  ]);

  await assert.rejects(() =>
    createPaymentForOrder({ id: "order-1", total: 100, userId: "user-1" })
  );
});

/* =========================================================
   L. vendor(i) complet activ(i) -> fluxul CARD existent
   rămâne funcțional (creează Checkout Session, nu aruncă)
========================================================= */
test("L. vendor complet activ -> Checkout Session creată normal", async () => {
  fakeDb.__setShipments([{ orderId: "order-1", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a")]);

  const payment = await createPaymentForOrder({
    id: "order-1",
    total: 150,
    currency: "RON",
    userId: "user-1",
  });

  assert.equal(payment.provider, "stripe");
  assert.equal(payment.redirectUrl, "https://checkout.stripe.test/cs_test_1");
  assert.equal(lastSessionCreateArgs.metadata.orderId, "order-1");
});

test("L. multi-vendor, toți activi -> Checkout Session creată normal", async () => {
  fakeDb.__setShipments([
    { orderId: "order-1", vendorId: "vendor-a" },
    { orderId: "order-1", vendorId: "vendor-b" },
  ]);
  fakeDb.__setVendors([readyVendor("vendor-a"), readyVendor("vendor-b")]);

  const payment = await createPaymentForOrder({
    id: "order-1",
    total: 150,
    currency: "RON",
    userId: "user-1",
  });

  assert.equal(payment.provider, "stripe");
});

/* =========================================================
   Comandă fără shipments -> nu blochează (nimic de verificat);
   nu ar trebui să existe în practică, dar nu trebuie să crape
   pe verificarea Stripe.
========================================================= */
test("comandă fără shipments -> verificarea Stripe nu blochează", async () => {
  fakeDb.__setShipments([]);
  fakeDb.__setVendors([]);

  const payment = await createPaymentForOrder({
    id: "order-empty",
    total: 100,
    currency: "RON",
    userId: "user-1",
  });

  assert.equal(payment.provider, "stripe");
});

/* =========================================================
   GUEST: success/cancel URL - guestAccessToken (neschimbat) vs.
   guestReturnToken (paymentToken din reminder-ul de plată)
========================================================= */

test("user autentificat: success -> /multumim?order=… (raportare achiziție), cancel -> pagina comenzii", async () => {
  fakeDb.__setShipments([{ orderId: "order-user-1", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a")]);

  await createPaymentForOrder({
    id: "order-user-1",
    total: 100,
    currency: "RON",
    userId: "user-1",
  });

  assert.equal(
    lastSessionCreateArgs.success_url,
    "https://app.test/multumim?order=order-user-1&payment=success"
  );

  assert.equal(
    lastSessionCreateArgs.cancel_url,
    "https://app.test/comanda/order-user-1?payment=cancelled"
  );
});

test("guest, doar guestAccessToken: success -> /multumim cu ?token=, cancel -> pagina publică a comenzii", async () => {
  fakeDb.__setShipments([{ orderId: "order-guest-1", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a")]);

  await createPaymentForOrder({
    id: "order-guest-1",
    total: 100,
    currency: "RON",
    isGuestOrder: true,
    guestAccessToken: "plain-guest-token",
  });

  assert.equal(
    lastSessionCreateArgs.success_url,
    "https://app.test/multumim?order=order-guest-1&token=plain-guest-token&payment=success"
  );

  assert.equal(
    lastSessionCreateArgs.cancel_url,
    "https://app.test/comanda-guest/order-guest-1?token=plain-guest-token&payment=cancelled"
  );
});

test("guest, cu guestReturnToken + guestReturnTokenParam=paymentToken (reminder plată): /multumim și cancel cu ?paymentToken=", async () => {
  fakeDb.__setShipments([{ orderId: "order-guest-2", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a")]);

  await createPaymentForOrder({
    id: "order-guest-2",
    total: 100,
    currency: "RON",
    isGuestOrder: true,
    guestReturnToken: "jwt-payment-token",
    guestReturnTokenParam: "paymentToken",
  });

  assert.equal(
    lastSessionCreateArgs.success_url,
    "https://app.test/multumim?order=order-guest-2&paymentToken=jwt-payment-token&payment=success"
  );

  assert.equal(
    lastSessionCreateArgs.cancel_url,
    "https://app.test/comanda-guest/order-guest-2?paymentToken=jwt-payment-token&payment=cancelled"
  );
});

test("guest, fără niciun token de acces -> guest_access_token_missing (neschimbat)", async () => {
  fakeDb.__setShipments([{ orderId: "order-guest-3", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a")]);

  await assert.rejects(
    () =>
      createPaymentForOrder({
        id: "order-guest-3",
        total: 100,
        currency: "RON",
        isGuestOrder: true,
      }),
    (err) => {
      assert.equal(err.message, "guest_access_token_missing");
      return true;
    }
  );
});

test("salvare condiționată: comanda nu mai e PENDING / neplătită -> sesiunea nouă e expirată imediat, plata refuzată", async () => {
  fakeDb.__setShipments([{ orderId: "order-gone", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a")]);
  fakeDb.__notPayable = new Set(["order-gone"]);
  expiredSessions.length = 0;

  try {
    await assert.rejects(
      () => createPaymentForOrder({ id: "order-gone", total: 100, currency: "RON", userId: "user-1" }),
      (err) => {
        assert.equal(err.code, "order_not_payable");
        assert.equal(err.status, 409);
        return true;
      }
    );
    assert.deepEqual(expiredSessions, ["cs_test_1"]);
  } finally {
    fakeDb.__notPayable = null;
  }
});

test("regula de expirare inactivă (implicit): sesiunea se creează fără expires_at, ca înainte", async () => {
  fakeDb.__setShipments([{ orderId: "order-plain", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a")]);

  await createPaymentForOrder({ id: "order-plain", total: 100, currency: "RON", userId: "user-1", paymentMethod: "CARD", createdAt: new Date(Date.now() - 5 * 60 * 60 * 1000) });
  assert.equal("expires_at" in lastSessionCreateArgs, false);
});

/* =========================================================
   Verificarea preventivă direct în Stripe
========================================================= */
test("cont activ la noi, dar inactiv în Stripe (sau Stripe indisponibil) -> nicio sesiune de plată", async () => {
  fakeDb.__setVendors([readyVendor("vendor-a"), readyVendor("vendor-b")]);
  fakeDb.__setShipments([
    { orderId: "order-live", vendorId: "vendor-a" },
    { orderId: "order-live", vendorId: "vendor-b" },
  ]);
  const order = { id: "order-live", orderNumber: "AF-L", total: 100, currency: "RON", shippingAddress: {}, userId: "u1" };
  lastSessionCreateArgs = null;

  for (const bad of [{ payouts_enabled: false }, { charges_enabled: false }, { capabilities: { transfers: "inactive" } }]) {
    accountOverrides = { "acct_vendor-b": bad };
    await assert.rejects(createPaymentForOrder(order), { code: "vendor_stripe_not_active" });
  }
  accountOverrides = {};

  const { retrieve } = fakeStripe.accounts;
  fakeStripe.accounts.retrieve = async () => { throw new Error("stripe_down"); };
  await assert.rejects(createPaymentForOrder(order), /stripe_down/);
  fakeStripe.accounts.retrieve = retrieve;
  assert.equal(lastSessionCreateArgs, null);
});

/* =========================================================
   Sesiuni duplicate: la orice sesiune nouă (marketplace și domeniul propriu)
   - sesiunile anterioare deschise se închid, chiar fără regula de expirare;
   - plătită / în curs -> nicio încasare nouă;
   - cereri simultane -> o singură sesiune (cheie de idempotență comună).
========================================================= */
const payable = (id) => {
  fakeDb.__setShipments([{ orderId: id, vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a")]);
};
const openSession = (id, orderId, extra = {}) => ({ id, status: "open", payment_status: "unpaid", payment_intent: null, metadata: { orderId }, ...extra });

test("reluarea plății: sesiunea anterioară deschisă se închide înainte de cea nouă (regula de expirare inactivă)", async () => {
  payable("order-retry");
  stripeSessions = [openSession("cs_old", "order-retry"), openSession("cs_other", "alta-comanda")];
  const res = await createPaymentForOrder({ id: "order-retry", total: 100, currency: "RON", userId: "user-1", paymentMethod: "CARD" });
  assert.deepEqual(expiredSessions, ["cs_old"], "doar sesiunea acestei comenzi");
  assert.equal(res.checkoutSessionId, "cs_test_1");
  assert.equal(lastSessionCreateOptions.idempotencyKey, checkoutSessionIdempotencyKey("order-retry", ["cs_old"]));
});

test("sesiune anterioară plătită -> order_already_paid, nicio sesiune nouă", async () => {
  payable("order-paid-stripe");
  stripeSessions = [openSession("cs_paid", "order-paid-stripe", { status: "complete", payment_status: "paid", payment_intent: "pi_1" })];
  lastSessionCreateArgs = null;
  await assert.rejects(() => createPaymentForOrder({ id: "order-paid-stripe", total: 100, userId: "user-1", paymentMethod: "CARD" }), (e) => e.code === "order_already_paid" && e.status === 409);
  assert.equal(lastSessionCreateArgs, null);
  assert.deepEqual(expiredSessions, []);
});

test("plată în curs de procesare (ex. 3-D Secure neterminat) -> card_payment_in_progress, nicio sesiune nouă", async () => {
  payable("order-processing");
  stripeSessions = [openSession("cs_auth", "order-processing", { payment_intent: "pi_auth" })];
  stripeIntents = { pi_auth: { id: "pi_auth", status: "requires_action" } };
  lastSessionCreateArgs = null;
  await assert.rejects(() => createPaymentForOrder({ id: "order-processing", total: 100, userId: "user-1", paymentMethod: "CARD" }), (e) => e.code === "card_payment_in_progress");
  assert.equal(lastSessionCreateArgs, null);
  assert.deepEqual(expiredSessions, [], "sesiunea cu plata în curs nu se închide");
});

test("comanda e deja plătită în DB -> refuz înainte de Stripe", async () => {
  payable("order-paid-db");
  orderStates["order-paid-db"] = { status: "PAID", paidAt: new Date() };
  lastSessionCreateArgs = null;
  await assert.rejects(() => createPaymentForOrder({ id: "order-paid-db", total: 100, userId: "user-1", paymentMethod: "CARD" }), (e) => e.code === "order_already_paid");
  assert.equal(lastSessionCreateArgs, null);
});

test("Stripe nu poate fi verificat -> nicio sesiune nouă (card_payment_in_progress)", async () => {
  payable("order-stripe-down");
  listFails = true;
  lastSessionCreateArgs = null;
  await assert.rejects(() => createPaymentForOrder({ id: "order-stripe-down", total: 100, userId: "user-1", paymentMethod: "CARD" }), (e) => e.code === "card_payment_in_progress");
  assert.equal(lastSessionCreateArgs, null);
});

test("cereri simultane pentru aceeași comandă -> o singură sesiune", async () => {
  payable("order-race");
  stripeSessions = [openSession("cs_prev", "order-race")];
  const order = { id: "order-race", total: 100, currency: "RON", userId: "user-1", paymentMethod: "CARD" };
  const [a, b] = await Promise.all([createPaymentForOrder(order), createPaymentForOrder(order)]);
  assert.equal(a.checkoutSessionId, b.checkoutSessionId);
  assert.equal(createCount, 1, "Stripe a creat o singură sesiune");
});

test("Stripe refuză a doua cerere cât prima e în lucru (idempotency) -> card_payment_in_progress", async () => {
  payable("order-race-2");
  createError = Object.assign(new Error("in use"), { type: "StripeIdempotencyError", code: "idempotency_key_in_use" });
  await assert.rejects(() => createPaymentForOrder({ id: "order-race-2", total: 100, userId: "user-1", paymentMethod: "CARD" }), (e) => e.code === "card_payment_in_progress" && e.status === 409);
});

test("cheia de idempotență: aceleași sesiuni -> aceeași cheie (ordinea nu contează); sesiune nouă -> cheie nouă", () => {
  assert.equal(checkoutSessionIdempotencyKey("o1", ["b", "a"]), checkoutSessionIdempotencyKey("o1", ["a", "b"]));
  assert.notEqual(checkoutSessionIdempotencyKey("o1", ["a"]), checkoutSessionIdempotencyKey("o1", ["a", "b"]));
  assert.notEqual(checkoutSessionIdempotencyKey("o1", []), checkoutSessionIdempotencyKey("o2", []));
});
